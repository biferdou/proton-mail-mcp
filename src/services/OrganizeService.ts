import type { ImapAdapter } from "../adapters/imap.js";
import { UserFacingError } from "../util/errors.js";
import { bareMessageId, encodeMessageId } from "../util/ids.js";
import type { Folder, FolderService } from "./FolderService.js";
import { exactMessageIdUids, type MailService } from "./MailService.js";

/** Most messages one call may change. Keeps a mistake (or an injected request) bounded. */
export const MAX_BATCH = 50;
const MAX_NAME_LENGTH = 100;

/** What happened to one message of a batch. One bad id never aborts the others. */
export interface ItemResult {
  /** The id Claude passed in. */
  id: string;
  ok: boolean;
  /** Subject of the message. Comes from email: wrap as untrusted before showing. */
  subject?: string;
  /** What was done, or why it failed. Never contains email text. */
  detail: string;
  /** Moves only: the message's id in its new folder, when the server reported it. */
  newId?: string;
}

export interface MarkParams {
  read?: boolean;
  starred?: boolean;
}

/** Names Proton or IMAP already use. A user folder or label must not shadow them. */
const RESERVED_NAMES = new Set(
  [
    "inbox",
    "folders",
    "labels",
    "archive",
    "trash",
    "spam",
    "junk",
    "sent",
    "drafts",
    "all mail",
    "starred",
    "outbox",
    "scheduled",
    "snoozed",
    "all drafts",
    "all sent",
    ".",
    "..",
  ].map((n) => n.toLowerCase()),
);

/**
 * Checks a name for a new folder or label. The IMAP hierarchy delimiter and wildcards
 * would let a name create nested paths or match other mailboxes, so they are refused.
 */
export function validateMailboxName(
  raw: string,
  what: "folder" | "label",
  delimiter = "/",
): string {
  const name = raw.trim();
  const bad = (why: string) =>
    new UserFacingError(`"${raw.slice(0, 60)}" is not a valid ${what} name: ${why}.`);
  if (!name) throw bad("it is empty");
  if (name.length > MAX_NAME_LENGTH) throw bad(`it is longer than ${MAX_NAME_LENGTH} characters`);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw bad("it has control characters");
  if (/[/\\]/.test(name) || name.includes(delimiter)) {
    throw bad(`it has a slash or the folder separator "${delimiter}"`);
  }
  if (/[*%"]/.test(name)) throw bad('it has one of * % "');
  if (RESERVED_NAMES.has(name.toLowerCase())) throw bad("that name is reserved");
  return name;
}

/** Folders that messages may be moved into. Everything else is a view or a label. */
const MOVE_TARGET_ROLES = new Set(["\\Inbox", "\\Archive", "\\Trash", "\\Junk"]);
/** Same folders by name, for servers that do not report special-use roles. */
const MOVE_TARGET_NAMES = new Set(["inbox", "archive", "trash", "spam", "junk"]);

const isMoveTarget = (f: Folder) =>
  f.kind === "folder" ||
  (f.kind === "system" &&
    ((f.role !== undefined && MOVE_TARGET_ROLES.has(f.role)) ||
      (f.role === undefined && MOVE_TARGET_NAMES.has(f.path.toLowerCase()))));

export class OrganizeService {
  constructor(
    private readonly imap: ImapAdapter,
    private readonly folders: FolderService,
    private readonly mail: MailService,
  ) {}

  // ---------------------------------------------------------------- flags

  async mark(ids: string[], params: MarkParams): Promise<ItemResult[]> {
    const add: string[] = [];
    const remove: string[] = [];
    if (params.read !== undefined) (params.read ? add : remove).push("\\Seen");
    if (params.starred !== undefined) (params.starred ? add : remove).push("\\Flagged");
    if (add.length + remove.length === 0) {
      throw new UserFacingError("Nothing to change.", "Set read and/or starred.");
    }
    const parts = [
      params.read === undefined ? "" : params.read ? "marked read" : "marked unread",
      params.starred === undefined ? "" : params.starred ? "starred" : "unstarred",
    ].filter(Boolean);

    return this.eachMessage(ids, async (id) => {
      return this.mail.withMessage(
        id,
        async (box, s) => {
          if (add.length) await box.addFlags([s.uid], add);
          if (remove.length) await box.removeFlags([s.uid], remove);
          return { subject: subjectOf(s.envelope?.subject), detail: parts.join(" and ") };
        },
        { writable: true },
      );
    });
  }

  // ---------------------------------------------------------------- move

  /** Where a move goes: "archive", "trash", "inbox", "spam", or a folder under Folders/. */
  async resolveDestination(input: string): Promise<Folder> {
    const wanted = input.trim();
    const lower = wanted.toLowerCase();
    const alias: Record<string, string> = { spam: "\\Junk", junk: "\\Junk" };
    const all = await this.folders.listFolders();
    let match: Folder | undefined;
    if (alias[lower]) match = all.find((f) => f.role === alias[lower]);
    else {
      // A folder and a label may share a name; for a move, the folder is what is meant.
      const real = all.filter((f) => f.kind !== "label");
      const byName = real.filter(
        (f) => f.path.toLowerCase() === lower || f.name.toLowerCase() === lower,
      );
      if (byName.length === 1) match = byName[0];
      else {
        const path = await this.folders.resolve(wanted);
        match = all.find((f) => f.path === path);
      }
    }
    if (!match) {
      throw new UserFacingError(`There is no folder called "${wanted}".`, moveHint(all));
    }
    if (!isMoveTarget(match)) {
      throw new UserFacingError(
        match.kind === "label"
          ? `"${match.path}" is a label, and moving mail into a label would take it out of its folder.`
          : `Mail cannot be moved into "${match.path}".`,
        match.kind === "label" ? "Use apply_labels to add a label." : moveHint(all),
      );
    }
    return match;
  }

  async move(ids: string[], destination: string): Promise<{ to: Folder; results: ItemResult[] }> {
    const to = await this.resolveDestination(destination);
    const labelPaths = new Set(
      (await this.folders.listFolders()).filter((f) => f.kind === "label").map((f) => f.path),
    );
    const results = await this.eachMessage(ids, (id) =>
      this.mail.withMessage(
        id,
        async (box, s) => {
          const subject = subjectOf(s.envelope?.subject);
          if (box.path === to.path) {
            return { subject, detail: `already in ${to.path}` };
          }
          if (labelPaths.has(box.path)) {
            throw new UserFacingError(
              "This id points at a label view of the message, not its folder.",
              "Search the message's real folder (for example INBOX) or All Mail and use that id.",
            );
          }
          const r = await box.moveTo([s.uid], to.path);
          const newUid = r.uidMap.get(s.uid);
          const messageId = bareMessageId(s.envelope?.messageId);
          const newId =
            newUid !== undefined && r.uidValidity !== undefined
              ? encodeMessageId({
                  path: to.path,
                  uidValidity: r.uidValidity,
                  uid: newUid,
                  messageId,
                })
              : undefined;
          return {
            subject,
            detail: `moved to ${to.path}`,
            newId,
          };
        },
        { writable: true },
      ),
    );
    return { to, results };
  }

  // ---------------------------------------------------------------- labels

  async applyLabels(ids: string[], labelNames: string[]): Promise<ItemResult[]> {
    const labels = await this.resolveLabels(labelNames);
    return this.eachMessage(ids, async (id) => {
      // Locate first and release the folder: IMAP folders are opened one at a time.
      const at = await this.locate(id);
      if (!at.messageId) {
        // Without a Message-ID we cannot tell whether the label is already there, and a
        // second copy could never be removed again (remove_labels needs the Message-ID).
        throw new UserFacingError(
          "This message has no Message-ID header, so its labels cannot be tracked.",
          "Apply the label in the Proton Mail app.",
        );
      }
      const added: string[] = [];
      const had: string[] = [];
      for (const label of labels) {
        if (await this.labelHas(label.path, at.messageId)) {
          had.push(label.name);
          continue;
        }
        // COPY into Labels/<name> is how Bridge applies a label; the message stays where it is.
        await this.imap.withMailbox(at.path, (box) => box.copyTo([at.uid], label.path));
        added.push(label.name);
      }
      const parts = [
        added.length ? `labeled ${added.join(", ")}` : "",
        had.length ? `already had ${had.join(", ")}` : "",
      ].filter(Boolean);
      return { subject: at.subject, detail: parts.join("; ") };
    });
  }

  async removeLabels(ids: string[], labelNames: string[]): Promise<ItemResult[]> {
    const labels = await this.resolveLabels(labelNames);
    return this.eachMessage(ids, async (id) => {
      const at = await this.locate(id);
      if (!at.messageId) {
        throw new UserFacingError(
          "This message has no Message-ID header, so its copy in the label cannot be identified.",
          "Remove the label in the Proton Mail app.",
        );
      }
      const removed: string[] = [];
      const lacked: string[] = [];
      for (const label of labels) {
        // Deleting the copy inside Labels/<name> removes only the label; the message
        // stays in its folder. resolveLabels guarantees the path is a label mailbox.
        const done = await this.imap.withMailbox(
          label.path,
          async (box) => {
            const uids = await exactMessageIdUids(box, at.messageId!);
            if (uids.length === 0) return false;
            await box.expunge(uids);
            return true;
          },
          { writable: true },
        );
        (done ? removed : lacked).push(label.name);
      }
      const parts = [
        removed.length ? `removed label ${removed.join(", ")}` : "",
        lacked.length ? `did not have ${lacked.join(", ")}` : "",
      ].filter(Boolean);
      return { subject: at.subject, detail: parts.join("; ") };
    });
  }

  // ---------------------------------------------------------------- create

  async createLabel(rawName: string): Promise<{ path: string; created: boolean }> {
    const d = await this.folders.delimiter();
    const name = validateMailboxName(rawName, "label", d);
    return this.create(`Labels${d}${name}`);
  }

  async createFolder(
    rawName: string,
    rawParent?: string,
  ): Promise<{ path: string; created: boolean }> {
    const d = await this.folders.delimiter();
    const name = validateMailboxName(rawName, "folder", d);
    let prefix = `Folders${d}`;
    if (rawParent?.trim()) {
      const all = await this.folders.listFolders();
      const p = rawParent.trim().toLowerCase();
      const parent = all.find(
        (f) => f.kind === "folder" && (f.path.toLowerCase() === p || f.name.toLowerCase() === p),
      );
      if (!parent) {
        throw new UserFacingError(
          `There is no folder called "${rawParent}" to create it in.`,
          "Create the parent first, or leave parent empty for a top-level folder.",
        );
      }
      prefix = `${parent.path}${d}`;
    }
    return this.create(`${prefix}${name}`);
  }

  private async create(path: string): Promise<{ path: string; created: boolean }> {
    const existing = (await this.folders.listFolders()).find(
      (f) => f.path.toLowerCase() === path.toLowerCase(),
    );
    if (existing) return { path: existing.path, created: false };
    try {
      const r = await this.imap.createMailbox(path);
      return { path, created: r.created };
    } finally {
      this.folders.invalidate();
    }
  }

  // ---------------------------------------------------------------- helpers

  private async resolveLabels(names: string[]): Promise<{ name: string; path: string }[]> {
    const all = (await this.folders.listFolders()).filter((f) => f.kind === "label");
    const out = new Map<string, { name: string; path: string }>();
    for (const raw of names) {
      const w = raw.trim().toLowerCase();
      const hit = all.find((f) => f.path.toLowerCase() === w || f.name.toLowerCase() === w);
      if (!hit) {
        throw new UserFacingError(
          `There is no label called "${raw.slice(0, 60)}".`,
          all.length
            ? `Existing labels: ${all.map((f) => f.name).join(", ")}. Use create_label to make a new one.`
            : "Use create_label to make it first.",
        );
      }
      out.set(hit.path, { name: hit.name, path: hit.path });
    }
    return [...out.values()];
  }

  private async locate(id: string) {
    return this.mail.withMessage(id, async (box, s) => ({
      path: box.path,
      uid: s.uid,
      messageId: bareMessageId(s.envelope?.messageId),
      subject: subjectOf(s.envelope?.subject),
    }));
  }

  private labelHas(labelPath: string, messageId: string): Promise<boolean> {
    return this.imap.withMailbox(labelPath, async (box) => {
      return (await exactMessageIdUids(box, messageId)).length > 0;
    });
  }

  /** Runs op for each distinct id (up to MAX_BATCH), turning each failure into a result. */
  private async eachMessage(
    ids: string[],
    op: (id: string) => Promise<{ subject?: string; detail: string; newId?: string }>,
  ): Promise<ItemResult[]> {
    const unique = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (unique.length === 0) throw new UserFacingError("No message ids were given.");
    if (unique.length > MAX_BATCH) {
      throw new UserFacingError(
        `Too many messages at once: ${unique.length}. The limit is ${MAX_BATCH} per call.`,
        "Split the list into smaller batches.",
      );
    }
    const results: ItemResult[] = [];
    for (const id of unique) {
      try {
        results.push({ id, ok: true, ...(await op(id)) });
      } catch (err) {
        const detail =
          err instanceof UserFacingError
            ? err.hint
              ? `${err.message} ${err.hint}`
              : err.message
            : `failed: ${err instanceof Error ? err.message : String(err)}`;
        results.push({ id, ok: false, detail });
      }
    }
    return results;
  }
}

function subjectOf(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t.slice(0, 120) : undefined;
}

function moveHint(all: Folder[]): string {
  return `Use one of: ${all
    .filter(isMoveTarget)
    .map((f) => f.path)
    .join(", ")}.`;
}

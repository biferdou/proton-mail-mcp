import type { ImapAdapter, RawMailbox } from "../adapters/imap.js";
import { UserFacingError } from "../util/errors.js";

export type FolderKind = "system" | "folder" | "label";

export interface Folder {
  /** Full IMAP path. Pass this to other tools. */
  path: string;
  /** Name shown in Proton, without the Folders/ or Labels/ prefix. */
  name: string;
  kind: FolderKind;
  /** IMAP special-use role, e.g. \Inbox, \Sent, \Trash. */
  role?: string;
  total?: number;
  unread?: number;
}

/**
 * Proton Mail Bridge shows custom folders under "Folders/" and labels under "Labels/".
 * Everything else (Inbox, Sent, Drafts, Archive, Spam, Trash, All Mail, Starred) is a system folder.
 */
export function toFolder(box: RawMailbox): Folder | undefined {
  // The bare "Folders" and "Labels" parents are containers, not real mailboxes.
  if (box.flags.includes("\\Noselect")) return undefined;

  const parts = box.path.split(box.delimiter || "/");
  const root = parts[0];
  let kind: FolderKind = "system";
  let name = box.path;
  if ((root === "Folders" || root === "Labels") && parts.length > 1) {
    kind = root === "Folders" ? "folder" : "label";
    name = parts.slice(1).join("/");
  }

  return {
    path: box.path,
    name,
    kind,
    role: box.specialUse,
    total: box.messages,
    unread: box.unseen,
  };
}

const SYSTEM_ORDER = [
  "\\Inbox",
  "\\Drafts",
  "\\Sent",
  "\\Flagged",
  "\\Archive",
  "\\Junk",
  "\\Trash",
  "\\All",
];

export class FolderService {
  private cache: { at: number; boxes: RawMailbox[] } | undefined;
  /** Bumped by invalidate(), so a list fetched before it is never cached as fresh. */
  private generation = 0;

  constructor(
    private readonly imap: ImapAdapter,
    private readonly now: () => number = Date.now,
  ) {}

  /** Folder lists barely change, and several tools need one per call. */
  private async mailboxes(): Promise<RawMailbox[]> {
    if (this.cache && this.now() - this.cache.at < 30_000) return this.cache.boxes;
    const generation = this.generation;
    const boxes = await this.imap.listMailboxes();
    if (generation === this.generation) this.cache = { at: this.now(), boxes };
    return boxes;
  }

  /** The hierarchy delimiter the server uses. Bridge uses "/". */
  async delimiter(): Promise<string> {
    const boxes = await this.mailboxes();
    return boxes.find((b) => b.delimiter)?.delimiter ?? "/";
  }

  /** Forget the cached folder list, e.g. after creating a folder or label. */
  invalidate(): void {
    this.generation++;
    this.cache = undefined;
  }

  /** Path of the folder with this special-use role, such as \All or \Sent. */
  async pathForRole(role: string): Promise<string | undefined> {
    const boxes = await this.mailboxes();
    return boxes.find((b) => b.specialUse === role && !b.flags.includes("\\Noselect"))?.path;
  }

  /**
   * Turns what Claude passes as a folder into a real IMAP path. Accepts the exact
   * path, a name as Proton shows it ("Work", "inbox"), or "all" for All Mail.
   */
  async resolve(input: string | undefined): Promise<string> {
    const wanted = (input ?? "INBOX").trim();
    const folders = await this.listFolders();
    const lower = wanted.toLowerCase();
    if (lower === "all" || lower === "all mail") {
      const all = folders.find((f) => f.role === "\\All");
      if (all) return all.path;
    }
    const exact = folders.find((f) => f.path === wanted);
    if (exact) return exact.path;
    const loose = folders.filter(
      (f) => f.path.toLowerCase() === lower || f.name.toLowerCase() === lower,
    );
    if (loose.length === 1) return loose[0]!.path;
    const role = folders.find((f) => f.role?.toLowerCase() === `\\${lower}`);
    if (role) return role.path;
    const choices = folders.map((f) => f.path).join(", ");
    throw new UserFacingError(
      loose.length > 1
        ? `"${wanted}" matches more than one folder: ${loose.map((f) => f.path).join(", ")}.`
        : `There is no folder called "${wanted}".`,
      `Pass one of these paths: ${choices}`,
    );
  }

  async listFolders(): Promise<Folder[]> {
    const boxes = await this.mailboxes();
    const folders = boxes.map(toFolder).filter((f): f is Folder => f !== undefined);
    const kindRank: Record<FolderKind, number> = { system: 0, folder: 1, label: 2 };
    const sysRank = (f: Folder) => {
      const i = f.role ? SYSTEM_ORDER.indexOf(f.role) : -1;
      return i === -1 ? SYSTEM_ORDER.length : i;
    };
    return folders.sort(
      (a, b) =>
        kindRank[a.kind] - kindRank[b.kind] ||
        (a.kind === "system" ? sysRank(a) - sysRank(b) : 0) ||
        a.name.localeCompare(b.name),
    );
  }
}

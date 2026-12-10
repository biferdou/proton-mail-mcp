import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import type {
  ImapAdapter,
  MailboxSession,
  OpenOptions,
  RawEnvelope,
  RawStructure,
  RawSummary,
  SearchQuery,
} from "../adapters/imap.js";
import { cleanBody, htmlToText, sliceText, snippet, tidy, type Slice } from "../format/body.js";
import { UserFacingError } from "../util/errors.js";
import { safeFilename } from "../util/filenames.js";
import {
  bareMessageId,
  decodeMessageId,
  encodeMessageId,
  parseMessageIdList,
  type MessageRef,
} from "../util/ids.js";
import type { FolderService } from "./FolderService.js";

export interface Address {
  name?: string;
  address?: string;
}

export interface MessageSummary {
  id: string;
  folder: string;
  date?: Date;
  from: Address[];
  to: Address[];
  cc: Address[];
  subject: string;
  unread: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
  size?: number;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  snippet?: string;
}

export interface SearchParams {
  /** Folder path or name. Defaults to INBOX. "all" searches All Mail. */
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  /** Matches headers and body. */
  text?: string;
  since?: Date;
  before?: Date;
  unread?: boolean;
  flagged?: boolean;
  hasAttachment?: boolean;
  limit: number;
  offset: number;
  snippets: boolean;
}

export interface SearchResult {
  folder: string;
  /** Exact number of matches, or undefined when filtering by attachment stopped early. */
  total?: number;
  offset: number;
  messages: MessageSummary[];
  nextOffset?: number;
}

export interface AttachmentInfo {
  /** 1-based, as passed to get_attachment. */
  index: number;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
}

export interface FullMessage {
  summary: MessageSummary;
  replyTo: Address[];
  body: Slice;
  attachments: AttachmentInfo[];
}

/** What replying to or forwarding a message needs from the original. */
export interface OriginalMessage {
  summary: MessageSummary;
  replyTo: Address[];
  /** Plain text of the body. Earlier quoted replies are trimmed unless keepQuoted was set. */
  text: string;
  /** Real (non-inline) attachments with their content, only when asked for. */
  attachments: { filename: string; contentType: string; content: Buffer }[];
}

export interface ThreadMessage {
  summary: MessageSummary;
  body: Slice;
  attachments: AttachmentInfo[];
}

export type AttachmentResult =
  | { kind: "text"; info: AttachmentInfo; body: Slice }
  | { kind: "image"; info: AttachmentInfo; data: Buffer }
  | { kind: "saved"; info: AttachmentInfo; path: string }
  | { kind: "binary"; info: AttachmentInfo };

/** Bigger messages are refused rather than loaded into memory. */
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
/** Enough of the source to find the first text part for a preview. */
const SNIPPET_BYTES = 48 * 1024;
/** Above this many matches, sort by UID (arrival order) instead of fetching every date. */
const MAX_DATE_SORT = 5000;
const MAX_THREAD_MESSAGES = 50;
/** Images Claude can look at directly. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;

export class MailService {
  constructor(
    private readonly imap: ImapAdapter,
    private readonly folders: FolderService,
    private readonly downloadDir: string,
  ) {}

  // ---------------------------------------------------------------- search

  async search(params: SearchParams): Promise<SearchResult> {
    const path = await this.folders.resolve(params.folder);
    return this.imap.withMailbox(path, async (box) => {
      const uids = await box.search(buildSearchQuery(params));
      const sorted = await sortNewestFirst(box, uids);

      let page: RawSummary[];
      let total: number | undefined = sorted.length;
      let nextOffset: number | undefined;

      if (params.hasAttachment === undefined) {
        const slice = sorted.slice(params.offset, params.offset + params.limit);
        page = orderLike(slice, await box.fetchSummaries(slice));
        if (params.offset + params.limit < sorted.length) nextOffset = params.offset + params.limit;
      } else {
        // IMAP can't search for attachments, so check the structure in batches.
        const wanted = params.offset + params.limit;
        const matches: RawSummary[] = [];
        let scanned = 0;
        while (scanned < sorted.length && matches.length < wanted + 1) {
          const batch = sorted.slice(scanned, scanned + 100);
          scanned += batch.length;
          for (const s of orderLike(batch, await box.fetchSummaries(batch))) {
            if (hasAttachments(s.structure) === params.hasAttachment) matches.push(s);
          }
        }
        page = matches.slice(params.offset, wanted);
        if (scanned >= sorted.length) total = matches.length;
        else total = undefined;
        if (matches.length > wanted) nextOffset = wanted;
      }

      const messages = page.map((s) => toSummary(box, s));
      if (params.snippets) {
        for (const m of messages) {
          const uid = decodeMessageId(m.id).uid;
          const source = await box.fetchSource(uid, SNIPPET_BYTES);
          if (!source) continue;
          try {
            const parsed = await simpleParser(source, { skipImageLinks: true });
            m.snippet = snippet(cleanBody(parsed));
          } catch {
            // A preview is optional. Leave it out if the message can't be parsed.
          }
        }
      }
      return { folder: path, total, offset: params.offset, messages, nextOffset };
    });
  }

  // ---------------------------------------------------------------- one message

  async getMessage(
    id: string,
    options: { offset: number; maxChars: number; includeQuoted: boolean },
  ): Promise<FullMessage> {
    return this.withMessage(id, async (box, summary) => {
      const parsed = await parseSource(box, summary.uid);
      const text = cleanBody(parsed, { keepQuoted: options.includeQuoted });
      return {
        summary: toSummary(box, summary, parsed),
        replyTo: addresses(parsed.replyTo),
        body: sliceText(text, options.offset, options.maxChars),
        attachments: attachmentList(parsed),
      };
    });
  }

  /** Reads a message in full for replying or forwarding. */
  async getOriginal(
    id: string,
    options: { keepQuoted: boolean; withAttachments: boolean },
  ): Promise<OriginalMessage> {
    return this.withMessage(id, async (box, summary) => {
      const parsed = await parseSource(box, summary.uid);
      const info = attachmentList(parsed);
      return {
        summary: toSummary(box, summary, parsed),
        replyTo: addresses(parsed.replyTo),
        text: cleanBody(parsed, { keepQuoted: options.keepQuoted }),
        attachments: options.withAttachments
          ? parsed.attachments.flatMap((a, i) => {
              const meta = info[i];
              return meta && !meta.inline
                ? [{ filename: meta.filename, contentType: a.contentType, content: a.content }]
                : [];
            })
          : [],
      };
    });
  }

  // ---------------------------------------------------------------- threads

  async getThread(id: string, options: { maxChars: number }): Promise<ThreadMessage[]> {
    // 1. Read the message we start from, for its Message-ID and References.
    const anchor = await this.withMessage(id, async (_box, s) => s);
    const known = new Set<string>();
    const add = (v: string | undefined) => {
      const bare = bareMessageId(v);
      if (bare) known.add(bare);
    };
    add(anchor.envelope?.messageId);
    add(anchor.envelope?.inReplyTo);
    parseMessageIdList(anchor.references).forEach(add);
    if (known.size === 0) {
      // No Message-ID at all: the thread is just this message.
      return [await this.threadEntry(id, options.maxChars)];
    }

    // 2. Look in All Mail when Bridge offers it, otherwise in the usual folders.
    const scope = await this.threadFolders();

    // 3. Grow the set of related Message-IDs until no new message turns up.
    const found = new Map<string, { path: string; summary: RawSummary; uidValidity: string }>();
    const searched = new Set<string>();
    for (let round = 0; round < 4; round++) {
      const pending = [...known].filter((m) => !searched.has(m)).slice(0, 25);
      if (pending.length === 0) break;
      pending.forEach((m) => searched.add(m));
      for (const path of scope) {
        await this.imap.withMailbox(path, async (box) => {
          const uids = await box.search(threadQuery(pending));
          const fresh = uids.filter(
            (uid) => ![...found.values()].some((f) => f.path === path && f.summary.uid === uid),
          );
          for (const s of await box.fetchSummaries(fresh.slice(0, MAX_THREAD_MESSAGES))) {
            const key = bareMessageId(s.envelope?.messageId) ?? `${path}#${s.uid}`;
            if (!found.has(key)) found.set(key, { path, summary: s, uidValidity: box.uidValidity });
            add(s.envelope?.messageId);
            add(s.envelope?.inReplyTo);
            parseMessageIdList(s.references).forEach(add);
          }
        });
      }
      if (found.size >= MAX_THREAD_MESSAGES) break;
    }
    if (found.size === 0) return [await this.threadEntry(id, options.maxChars)];

    // 4. Oldest first, then read each body with a share of the character budget.
    const items = [...found.values()]
      .sort((a, b) => dateOf(a.summary) - dateOf(b.summary))
      .slice(-MAX_THREAD_MESSAGES);
    const perMessage = Math.max(600, Math.floor(options.maxChars / items.length));
    const out: ThreadMessage[] = [];
    for (const item of items) {
      const ref: MessageRef = {
        path: item.path,
        uidValidity: item.uidValidity,
        uid: item.summary.uid,
        messageId: bareMessageId(item.summary.envelope?.messageId),
      };
      out.push(await this.threadEntry(encodeMessageId(ref), perMessage));
    }
    return out;
  }

  private async threadEntry(id: string, maxChars: number): Promise<ThreadMessage> {
    return this.withMessage(id, async (box, summary) => {
      const parsed = await parseSource(box, summary.uid);
      return {
        summary: toSummary(box, summary, parsed),
        body: sliceText(cleanBody(parsed), 0, maxChars),
        attachments: attachmentList(parsed),
      };
    });
  }

  private async threadFolders(): Promise<string[]> {
    const all = await this.folders.pathForRole("\\All");
    if (all) return [all];
    // Servers without special-use flags: fall back to the usual folder names.
    const list = await this.folders.listFolders();
    const paths = new Set<string>(["INBOX"]);
    for (const [role, name] of [
      ["\\Sent", "sent"],
      ["\\Archive", "archive"],
    ] as const) {
      const p =
        (await this.folders.pathForRole(role)) ??
        list.find((f) => f.kind === "system" && f.path.toLowerCase() === name)?.path;
      if (p) paths.add(p);
    }
    return [...paths];
  }

  // ---------------------------------------------------------------- attachments

  async getAttachment(
    id: string,
    which: number | string,
    options: { save: boolean; offset: number; maxChars: number },
  ): Promise<AttachmentResult> {
    return this.withMessage(id, async (box, summary) => {
      const parsed = await parseSource(box, summary.uid);
      const list = attachmentList(parsed);
      const pos =
        typeof which === "number"
          ? which - 1
          : list.findIndex((a) => a.filename.toLowerCase() === which.trim().toLowerCase());
      const info = list[pos];
      const att = parsed.attachments[pos];
      if (!info || !att) {
        throw new UserFacingError(
          `This message has no attachment ${typeof which === "number" ? `number ${which}` : `called "${which}"`}.`,
          list.length
            ? `Its attachments are: ${list.map((a) => `${a.index}. ${a.filename}`).join(", ")}.`
            : "This message has no attachments.",
        );
      }

      if (options.save) {
        const path = await this.saveFile(info.filename, att.content);
        return { kind: "saved", info, path };
      }
      const type = info.contentType.toLowerCase();
      if (isTextType(type, info.filename)) {
        let text = decodeText(att.content, att.contentType);
        if (type === "text/html" || /\.html?$/i.test(info.filename)) text = htmlToText(text, true);
        return {
          kind: "text",
          info,
          body: sliceText(tidy(text), options.offset, options.maxChars),
        };
      }
      if (IMAGE_TYPES.has(type) && att.content.length <= MAX_IMAGE_BYTES) {
        return { kind: "image", info, data: att.content };
      }
      return { kind: "binary", info };
    });
  }

  /** Writes into the download folder only, never overwriting an existing file. */
  private async saveFile(filename: string, content: Buffer): Promise<string> {
    await mkdir(this.downloadDir, { recursive: true });
    const safe = safeFilename(filename);
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length) || "attachment";
    for (let n = 0; n < 1000; n++) {
      const name = n === 0 ? `${stem}${ext}` : `${stem} (${n})${ext}`;
      const path = join(this.downloadDir, name);
      try {
        await writeFile(path, content, { flag: "wx", mode: 0o600 });
        return path;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new UserFacingError(
            `Could not save the attachment to ${this.downloadDir}.`,
            `Check that the folder exists and is writable, or pick another download folder in the extension settings. (${(err as Error).message})`,
          );
        }
      }
    }
    throw new UserFacingError(`Too many files called ${safe} in ${this.downloadDir}.`);
  }

  // ---------------------------------------------------------------- finding a message again

  /**
   * Opens the folder a message id points to and runs fn with its summary. If the
   * message moved (UID gone or folder rebuilt), finds it again by Message-ID.
   */
  async withMessage<T>(
    id: string,
    fn: (box: MailboxSession, summary: RawSummary) => Promise<T>,
    options: OpenOptions = {},
  ): Promise<T> {
    const ref = decodeMessageId(id);
    const tryFolder = (path: string, uidFromRef: boolean) =>
      this.imap
        .withMailbox(
          path,
          async (box) => {
            let summary: RawSummary | undefined;
            if (uidFromRef) {
              if (box.uidValidity === ref.uidValidity) {
                [summary] = await box.fetchSummaries([ref.uid]);
              }
            } else if (ref.messageId) {
              summary = (await exactMessageIdSummaries(box, ref.messageId)).at(-1);
            }
            if (!summary) return { found: false as const };
            if (
              uidFromRef &&
              ref.messageId &&
              bareMessageId(summary.envelope?.messageId) !== ref.messageId
            ) {
              return { found: false as const };
            }
            return { found: true as const, value: await fn(box, summary) };
          },
          options,
        )
        .catch((err) => {
          // A folder that was deleted or renamed just means "look elsewhere".
          if (err instanceof UserFacingError && err.message.startsWith("Could not open the folder"))
            return { found: false as const };
          throw err;
        });

    const first = await tryFolder(ref.path, true);
    if (first.found) return first.value;
    if (ref.messageId) {
      const candidates = new Set<string>([ref.path]);
      for (const role of ["\\All", "\\Archive", "\\Trash", "\\Sent", "\\Junk"]) {
        const p = await this.folders.pathForRole(role);
        if (p) candidates.add(p);
      }
      candidates.add("INBOX");
      for (const path of candidates) {
        const r = await tryFolder(path, false);
        if (r.found) return r.value;
      }
    }
    throw new UserFacingError(
      "That message could not be found. It may have been deleted.",
      "Search again with search_messages to get a current id.",
    );
  }
}

// ---------------------------------------------------------------- helpers (exported for tests)

/**
 * Messages whose Message-ID is exactly messageId, lowest UID first. IMAP header search is
 * a substring match, so the hits are fetched and compared; otherwise "1@a.com" would also
 * match "11@a.com".
 */
export async function exactMessageIdSummaries(
  box: MailboxSession,
  messageId: string,
): Promise<RawSummary[]> {
  const hits = await box.search({ header: { "message-id": messageId } });
  if (hits.length === 0) return [];
  const wanted = messageId.toLowerCase();
  const summaries = await box.fetchSummaries(hits);
  return summaries
    .filter((s) => bareMessageId(s.envelope?.messageId)?.toLowerCase() === wanted)
    .sort((a, b) => a.uid - b.uid);
}

/** UIDs of the messages whose Message-ID is exactly messageId, lowest first. */
export async function exactMessageIdUids(
  box: MailboxSession,
  messageId: string,
): Promise<number[]> {
  return (await exactMessageIdSummaries(box, messageId)).map((s) => s.uid);
}

export function buildSearchQuery(p: Partial<SearchParams>): SearchQuery {
  const q: SearchQuery = {};
  if (p.from) q.from = p.from;
  if (p.to) q.to = p.to;
  if (p.subject) q.subject = p.subject;
  if (p.text) q.text = p.text;
  if (p.since) q.since = p.since;
  if (p.before) q.before = p.before;
  if (p.unread !== undefined) q.seen = !p.unread;
  if (p.flagged !== undefined) q.flagged = p.flagged;
  if (Object.keys(q).length === 0) q.all = true;
  return q;
}

/** Finds messages whose own Message-ID, or whose References/In-Reply-To, mention any of ids. */
export function threadQuery(ids: string[]): SearchQuery {
  const terms = ids.flatMap((id): SearchQuery[] => [
    { header: { "message-id": id } },
    { header: { references: id } },
    { header: { "in-reply-to": id } },
  ]);
  return terms.length === 1 ? terms[0]! : { or: terms };
}

async function sortNewestFirst(box: MailboxSession, uids: number[]): Promise<number[]> {
  const byUid = [...uids].sort((a, b) => b - a);
  if (uids.length <= 1 || uids.length > MAX_DATE_SORT) return byUid;
  const dates = await box.fetchDates(uids);
  return byUid.sort(
    (a, b) => (dates.get(b)?.getTime() ?? 0) - (dates.get(a)?.getTime() ?? 0) || b - a,
  );
}

function orderLike(uids: number[], summaries: RawSummary[]): RawSummary[] {
  const byUid = new Map(summaries.map((s) => [s.uid, s]));
  return uids.map((u) => byUid.get(u)).filter((s): s is RawSummary => s !== undefined);
}

function dateOf(s: RawSummary): number {
  const d = s.envelope?.date ?? s.internalDate;
  return d ? new Date(d).getTime() : 0;
}

/** True if any part is a real attachment, not just an inline image in the body. */
export function hasAttachments(node: RawStructure | undefined): boolean {
  if (!node) return false;
  if (node.childNodes?.length) return node.childNodes.some(hasAttachments);
  const disposition = node.disposition?.toLowerCase();
  if (disposition === "attachment") return true;
  if (disposition === "inline") return false;
  const named = node.dispositionParameters?.filename ?? node.parameters?.name;
  return Boolean(named) && !node.type.startsWith("text/");
}

function envelopeAddresses(list: RawEnvelope["from"]): Address[] {
  return (list ?? []).map((a) => ({ name: a.name || undefined, address: a.address || undefined }));
}

function addresses(obj: AddressObject | AddressObject[] | undefined): Address[] {
  if (!obj) return [];
  const all = Array.isArray(obj) ? obj : [obj];
  return all.flatMap((o) =>
    o.value.flatMap((v) =>
      v.group
        ? v.group.map((g) => ({ name: g.name || undefined, address: g.address || undefined }))
        : [{ name: v.name || undefined, address: v.address || undefined }],
    ),
  );
}

function toSummary(box: MailboxSession, s: RawSummary, parsed?: ParsedMail): MessageSummary {
  const env = s.envelope ?? {};
  const messageId = bareMessageId(env.messageId) ?? bareMessageId(parsed?.messageId);
  const flags = new Set(s.flags);
  const refs = parsed?.references;
  return {
    id: encodeMessageId({ path: box.path, uidValidity: box.uidValidity, uid: s.uid, messageId }),
    folder: box.path,
    date: env.date ? new Date(env.date) : (parsed?.date ?? s.internalDate),
    from: parsed ? addresses(parsed.from) : envelopeAddresses(env.from),
    to: parsed ? addresses(parsed.to) : envelopeAddresses(env.to),
    cc: parsed ? addresses(parsed.cc) : envelopeAddresses(env.cc),
    subject: (parsed?.subject ?? env.subject ?? "").trim(),
    unread: !flags.has("\\Seen"),
    flagged: flags.has("\\Flagged"),
    answered: flags.has("\\Answered"),
    hasAttachments: parsed
      ? attachmentList(parsed).some((a) => !a.inline)
      : hasAttachments(s.structure),
    size: s.size,
    messageId,
    inReplyTo: bareMessageId(env.inReplyTo ?? parsed?.inReplyTo),
    references: refs
      ? (Array.isArray(refs) ? refs : [refs]).flatMap((r) => parseMessageIdList(r))
      : parseMessageIdList(s.references),
  };
}

async function parseSource(box: MailboxSession, uid: number): Promise<ParsedMail> {
  const source = await box.fetchSource(uid);
  if (!source) {
    throw new UserFacingError("That message is no longer in this folder.", "Search again.");
  }
  if (source.length > MAX_MESSAGE_BYTES) {
    throw new UserFacingError(
      `That message is ${Math.round(source.length / 1024 / 1024)} MB, which is too large to read here.`,
    );
  }
  return simpleParser(source, { skipImageLinks: true });
}

function attachmentList(parsed: ParsedMail): AttachmentInfo[] {
  return parsed.attachments.map((a, i) => ({
    index: i + 1,
    filename: a.filename || `attachment-${i + 1}${guessExtension(a.contentType)}`,
    contentType: a.contentType,
    size: a.size,
    inline: a.related === true || (a.contentDisposition === "inline" && Boolean(a.cid)),
  }));
}

function guessExtension(type: string): string {
  const map: Record<string, string> = {
    "text/calendar": ".ics",
    "text/plain": ".txt",
    "text/html": ".html",
    "application/pdf": ".pdf",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "message/rfc822": ".eml",
  };
  return map[type.toLowerCase()] ?? "";
}

const TEXT_APP_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/yaml",
  "application/csv",
  "application/ics",
  "message/rfc822",
]);
const TEXT_EXTENSIONS =
  /\.(txt|md|csv|tsv|json|xml|ya?ml|ics|vcf|html?|log|ini|toml|eml|js|ts|py|sh)$/i;

function isTextType(type: string, filename: string): boolean {
  return (
    type.startsWith("text/") ||
    TEXT_APP_TYPES.has(type) ||
    (type === "application/octet-stream" && TEXT_EXTENSIONS.test(filename))
  );
}

function decodeText(content: Buffer, contentType: string): string {
  const charset = /charset="?([^";\s]+)"?/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(content);
  } catch {
    return content.toString("utf8");
  }
}

export { safeFilename };

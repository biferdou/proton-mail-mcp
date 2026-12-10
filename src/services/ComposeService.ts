import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import type { ImapAdapter } from "../adapters/imap.js";
import {
  addressKey,
  assertNoControlChars,
  cleanDisplayName,
  dedupe,
  isPlainAddress,
  parseMailboxes,
  type Mailbox,
} from "../safety/addresses.js";
import { MAX_TOTAL_ATTACHMENT_BYTES, type AttachmentPolicy } from "../safety/attachments.js";
import { UserFacingError } from "../util/errors.js";
import { safeFilename } from "../util/filenames.js";
import { encodeMessageId } from "../util/ids.js";
import type { FolderService } from "./FolderService.js";
import type { Address, MailService, OriginalMessage } from "./MailService.js";

export type ComposeMode = "new" | "reply" | "reply_all" | "forward";

export interface ComposeInput {
  mode?: ComposeMode;
  /** Message id of the mail being replied to or forwarded. */
  originalId?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  /** Absolute paths of local files, checked by the attachment policy. */
  attachments?: string[];
  /** Forward only: also attach the original's attachments. */
  includeOriginalAttachments?: boolean;
  /** Replies only: quote the original below the new text. Default true. */
  quote?: boolean;
}

export interface ComposedMessage {
  /** The finished message. Contains the Bcc header only when built for a draft. */
  raw: Buffer;
  messageId: string;
  from: string;
  to: Mailbox[];
  cc: Mailbox[];
  bcc: Mailbox[];
  subject: string;
  /** The text part, for showing the user what was written. */
  text: string;
  attachmentNames: string[];
  mode: ComposeMode;
}

export interface DraftResult {
  /** Id usable with send_message as draft_id. */
  id: string;
  folder: string;
  message: ComposedMessage;
}

const MAX_QUOTE_CHARS = 8000;
const MAX_FORWARD_CHARS = 30000;
const MAX_REFERENCES = 20;

export interface ComposeOptions {
  /** The only address mail is written from. */
  fromAddress: string | undefined;
  /** Addresses that count as "me" when working out who a reply goes to. */
  selfAddresses: string[];
  now?: () => Date;
}

/** Builds outgoing messages (new, reply, reply-all, forward) and saves drafts. */
export class ComposeService {
  private readonly now: () => Date;
  private readonly self: Set<string>;

  constructor(
    private readonly imap: ImapAdapter,
    private readonly folders: FolderService,
    private readonly mail: MailService,
    private readonly attachments: AttachmentPolicy,
    private readonly options: ComposeOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.self = new Set(
      [...options.selfAddresses, ...(options.fromAddress ? [options.fromAddress] : [])].map(
        addressKey,
      ),
    );
  }

  /** The address mail is sent from, or an error saying how to set one. */
  get sender(): string {
    const from = this.options.fromAddress;
    if (!from) {
      throw new UserFacingError(
        "The Bridge username is not an email address, so there is no address to send from.",
        "Set PROTON_MCP_FROM_ADDRESS to your Proton email address.",
      );
    }
    return from;
  }

  // ---------------------------------------------------------------- building

  async compose(input: ComposeInput, build: { keepBcc: boolean }): Promise<ComposedMessage> {
    const mode = input.mode ?? "new";
    const from = this.sender;
    if (mode === "new" && input.originalId) {
      throw new UserFacingError(
        'original_id is only used with mode "reply", "reply_all" or "forward".',
      );
    }
    if (mode !== "new" && !input.originalId) {
      throw new UserFacingError(`Mode "${mode}" needs original_id, the id of the message.`);
    }
    if (input.body === undefined) throw new UserFacingError("The message needs a body.");
    if (input.includeOriginalAttachments && mode !== "forward") {
      throw new UserFacingError("include_original_attachments only applies when forwarding.");
    }

    const typedTo = parseMailboxes(input.to, "To");
    const typedCc = parseMailboxes(input.cc, "Cc");
    const typedBcc = parseMailboxes(input.bcc, "Bcc");
    if (input.subject !== undefined) assertNoControlChars(input.subject, "The subject");
    const body = input.body.replace(/\r\n?/g, "\n").replace(/\0/g, "");

    let original: OriginalMessage | undefined;
    if (mode !== "new") {
      original = await this.mail.getOriginal(input.originalId!, {
        keepQuoted: mode === "forward",
        withAttachments: mode === "forward" && input.includeOriginalAttachments === true,
      });
    }

    let derivedTo: Mailbox[] = [];
    let derivedCc: Mailbox[] = [];
    if (original && (mode === "reply" || mode === "reply_all")) {
      ({ to: derivedTo, cc: derivedCc } = this.replyRecipients(original, mode === "reply_all"));
    }
    const seen = new Set<string>();
    const to = dedupe([...derivedTo, ...typedTo], seen);
    const cc = dedupe([...derivedCc, ...typedCc], seen);
    const bcc = dedupe(typedBcc, seen);
    if (to.length + cc.length + bcc.length === 0) {
      throw new UserFacingError(
        "The message has no recipients.",
        mode === "forward"
          ? "Say who to forward it to, using the to field."
          : "Add at least one address in to, cc or bcc.",
      );
    }

    let subject = input.subject?.trim();
    if (!subject) {
      if (mode === "new") throw new UserFacingError("A new message needs a subject.");
      subject = prefixSubject(mode, original?.summary.subject ?? "");
    }
    if (subject.length > 500) throw new UserFacingError("The subject is too long (500 max).");

    let text = body;
    if (original) {
      if (mode === "forward") text += "\n\n" + forwardBlock(original);
      else if (input.quote !== false) text += "\n\n" + quoteBlock(original);
    }

    const files = await this.attachments.load(input.attachments ?? []);
    let total = files.reduce((n, f) => n + f.content.length, 0);
    const parts = files.map((f) => ({ filename: f.filename, content: f.content }));
    for (const a of original?.attachments ?? []) {
      total += a.content.length;
      if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new UserFacingError(
          "The attachments together are too large to send.",
          "Forward without the original's attachments, or attach fewer files.",
        );
      }
      parts.push({ filename: safeFilename(a.filename), content: a.content });
    }

    const threading =
      original && mode !== "forward" ? threadHeaders(original) : { inReplyTo: undefined, refs: [] };
    const messageId = `<${randomUUID()}@${from.slice(from.indexOf("@") + 1)}>`;
    const composer = new MailComposer({
      from: { address: from },
      to,
      cc,
      bcc,
      subject,
      text,
      messageId,
      date: this.now(),
      inReplyTo: threading.inReplyTo,
      references: threading.refs.length ? threading.refs : undefined,
      attachments: parts,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    const node = composer.compile();
    node.keepBcc = build.keepBcc;
    const raw = await node.build();

    return {
      raw,
      messageId,
      from,
      to,
      cc,
      bcc,
      subject,
      text,
      attachmentNames: parts.map((p) => p.filename),
      mode,
    };
  }

  // ---------------------------------------------------------------- drafts

  async createDraft(input: ComposeInput): Promise<DraftResult> {
    const message = await this.compose(input, { keepBcc: true });
    const folder = await this.draftsPath();
    const stored = await this.imap.append(folder, message.raw, ["\\Seen", "\\Draft"]);
    const id = encodeMessageId({
      path: folder,
      uidValidity: stored.uidValidity ?? "0",
      uid: stored.uid ?? 0,
      messageId: message.messageId.slice(1, -1),
    });
    return { id, folder, message };
  }

  async draftsPath(): Promise<string> {
    const byRole = await this.folders.pathForRole("\\Drafts");
    return byRole ?? (await this.folders.resolve("Drafts"));
  }

  // ---------------------------------------------------------------- replies

  private replyRecipients(
    original: OriginalMessage,
    all: boolean,
  ): { to: Mailbox[]; cc: Mailbox[] } {
    const s = original.summary;
    const mine = (list: Address[]) =>
      list.some((a) => a.address && this.self.has(addressKey(a.address)));
    // Answering something I sent goes to the people I sent it to.
    const primary = mine(s.from) ? s.to : original.replyTo.length ? original.replyTo : s.from;
    const primaryList = usable(primary);
    const notMe = primaryList.filter((m) => !this.self.has(addressKey(m.address)));
    // A note to myself is answered to myself.
    const to = notMe.length ? notMe : primaryList;
    let cc: Mailbox[] = [];
    if (all) {
      const others = usable([...s.to, ...s.cc]).filter(
        (m) => !this.self.has(addressKey(m.address)),
      );
      const known = new Set(to.map((m) => addressKey(m.address)));
      cc = others.filter((m) => !known.has(addressKey(m.address)));
      if (to.length === 0 && cc.length > 0) return { to: cc, cc: [] };
    }
    return { to, cc };
  }
}

/** Addresses read from an email, kept only if they are plain and safe to write to. */
function usable(list: Address[]): Mailbox[] {
  const out: Mailbox[] = [];
  for (const a of list) {
    const address = a.address?.trim();
    if (!address || !isPlainAddress(address)) continue;
    const name = cleanDisplayName(a.name);
    out.push(name ? { name, address } : { address });
  }
  return dedupe(out);
}

// eslint-disable-next-line no-control-regex
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

export function prefixSubject(mode: ComposeMode, original: string): string {
  const subject = original.replace(CONTROL_RUN, " ").trim().slice(0, 400);
  if (mode === "forward") return /^(fwd?|fw)\s*:/i.test(subject) ? subject : `Fwd: ${subject}`;
  if (mode === "new") return subject;
  return /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/** In-Reply-To and References for a reply: the original's chain plus the original itself. */
export function threadHeaders(original: OriginalMessage): { inReplyTo?: string; refs: string[] } {
  const id = original.summary.messageId;
  if (!id) return { refs: [] };
  const chain = original.summary.references.filter((r) => r !== id);
  const kept =
    chain.length + 1 > MAX_REFERENCES ? [chain[0]!, ...chain.slice(-(MAX_REFERENCES - 2))] : chain;
  return { inReplyTo: `<${id}>`, refs: [...kept, id].map((r) => `<${r}>`) };
}

const who = (a: Address | undefined) =>
  !a?.address
    ? "someone"
    : a.name && cleanDisplayName(a.name)
      ? `${cleanDisplayName(a.name)} <${a.address}>`
      : a.address;

const stamp = (d: Date | undefined) =>
  d && !Number.isNaN(d.getTime())
    ? d.toISOString().slice(0, 16).replace("T", " ") + " UTC"
    : "an earlier date";

function quoteBlock(original: OriginalMessage): string {
  let text = original.text;
  if (text.length > MAX_QUOTE_CHARS)
    text = text.slice(0, MAX_QUOTE_CHARS) + "\n[rest of the original omitted]";
  const quoted = text
    .split("\n")
    .map((l) => (l ? `> ${l}` : ">"))
    .join("\n");
  const s = original.summary;
  return `On ${stamp(s.date)}, ${who(s.from[0])} wrote:\n${quoted}`;
}

function forwardBlock(original: OriginalMessage): string {
  const s = original.summary;
  const list = (l: Address[]) => l.map(who).join(", ");
  let text = original.text;
  if (text.length > MAX_FORWARD_CHARS)
    text = text.slice(0, MAX_FORWARD_CHARS) + "\n[rest of the message omitted]";
  const head = [
    "---------- Forwarded message ----------",
    `From: ${list(s.from)}`,
    `Date: ${stamp(s.date)}`,
    `Subject: ${s.subject.replace(CONTROL_RUN, " ")}`,
    `To: ${list(s.to)}`,
    ...(s.cc.length ? [`Cc: ${list(s.cc)}`] : []),
  ];
  return `${head.join("\n")}\n\n${text}`;
}

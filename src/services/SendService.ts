import { simpleParser, type AddressObject } from "mailparser";
import type { SmtpAdapter } from "../adapters/smtp.js";
import { addressKey, isPlainAddress } from "../safety/addresses.js";
import type { SendGuard } from "../safety/sendGuard.js";
import type { SendLog } from "../safety/sendLog.js";
import { UserFacingError } from "../util/errors.js";
import { logger } from "../util/logger.js";
import { removeHeader } from "../util/mime.js";
import type { ComposeInput, ComposeService } from "./ComposeService.js";
import type { MailService } from "./MailService.js";

export interface SendInput extends ComposeInput {
  /** Send this saved draft instead of composing a new message. */
  draftId?: string;
}

export interface SendResult {
  messageId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachmentNames: string[];
  /** Recipients the server refused while accepting others. */
  rejected: string[];
  fromDraft: boolean;
  /** For a draft: whether it was removed from Drafts afterwards. */
  draftRemoved?: boolean;
}

interface Outgoing {
  raw: Buffer;
  messageId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachmentNames: string[];
}

/** Sends mail over SMTP, but only after every safety rule has passed. */
export class SendService {
  /** Sends run one at a time, so the rate limit cannot be beaten with parallel calls. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly mail: MailService,
    private readonly compose: ComposeService,
    private readonly smtp: SmtpAdapter,
    private readonly guard: SendGuard,
    private readonly log: SendLog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async send(input: SendInput): Promise<SendResult> {
    // Checked before anything else, so a disabled server never reads or builds a message.
    this.guard.assertEnabled();
    const run = this.queue.then(() => this.sendNow(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sendNow(input: SendInput): Promise<SendResult> {
    this.guard.assertEnabled();
    const { draftId, ...fields } = input;
    const out = draftId ? await this.loadDraft(draftId, fields) : await this.fromFields(fields);

    const everyone = [...out.to, ...out.cc, ...out.bcc];
    this.guard.assertRecipients(everyone);
    await this.guard.assertWithinRate();
    await this.log.prepare();

    const receipt = await this.smtp.send({
      envelope: { from: this.compose.sender, to: unique(everyone) },
      raw: out.raw,
    });
    if (receipt.accepted.length === 0) {
      throw new UserFacingError(
        "Proton Mail Bridge accepted no recipients, so nothing was sent.",
        "Check the addresses.",
      );
    }

    try {
      await this.log.append({
        at: this.now().toISOString(),
        from: this.compose.sender,
        to: out.to,
        cc: out.cc,
        bcc: out.bcc,
        subject: out.subject,
        messageId: out.messageId,
      });
    } catch (err) {
      // The mail is already out; failing now would invite a second send.
      logger.error({ err: (err as Error).message }, "Could not write the send log");
    }

    const result: SendResult = {
      messageId: out.messageId,
      from: this.compose.sender,
      to: out.to,
      cc: out.cc,
      bcc: out.bcc,
      subject: out.subject,
      attachmentNames: out.attachmentNames,
      rejected: receipt.rejected,
      fromDraft: draftId !== undefined,
    };
    if (draftId) result.draftRemoved = await this.removeDraft(draftId);
    return result;
  }

  private async fromFields(fields: ComposeInput): Promise<Outgoing> {
    const m = await this.compose.compose(fields, { keepBcc: false });
    return {
      raw: m.raw,
      messageId: m.messageId,
      to: m.to.map((x) => x.address),
      cc: m.cc.map((x) => x.address),
      bcc: m.bcc.map((x) => x.address),
      subject: m.subject,
      attachmentNames: m.attachmentNames,
    };
  }

  /** Reads a saved draft. Only mail in the Drafts folder can be sent this way. */
  private async loadDraft(id: string, extra: ComposeInput): Promise<Outgoing> {
    const given = Object.entries(extra)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k);
    if (given.length > 0) {
      throw new UserFacingError(
        "draft_id cannot be combined with message fields.",
        `Send the draft as it is, or leave draft_id out and pass the full message. (Also given: ${given.join(", ")})`,
      );
    }
    const drafts = await this.compose.draftsPath();
    const sender = this.compose.sender;
    const raw = await this.mail.withMessage(id, async (box, summary) => {
      if (box.path !== drafts) {
        throw new UserFacingError(
          "That message is not in the Drafts folder, so it cannot be sent with send_message.",
          "Create a draft with create_draft and send that, or pass the message fields directly.",
        );
      }
      const source = await box.fetchSource(summary.uid);
      if (!source) throw new UserFacingError("The draft is no longer in the Drafts folder.");
      return source;
    });

    const parsed = await simpleParser(raw);
    const fromKeys = addressesOf(parsed.from).map(addressKey);
    if (fromKeys.length !== 1 || fromKeys[0] !== addressKey(sender)) {
      throw new UserFacingError(
        `The draft is from ${addressesOf(parsed.from).join(", ") || "no sender"}, but this server only sends as ${sender}.`,
        "Create the draft again with create_draft.",
      );
    }
    const to = addressesOf(parsed.to);
    const cc = addressesOf(parsed.cc);
    const bcc = addressesOf(parsed.bcc);
    const bad = [...to, ...cc, ...bcc].find((a) => !isPlainAddress(a));
    if (bad) {
      throw new UserFacingError(
        `The draft has a recipient that is not a plain email address: "${bad.slice(0, 80)}".`,
        "Fix the draft in Proton Mail, or create it again with create_draft.",
      );
    }
    return {
      // Bcc recipients go in the envelope only; the header must not reach the other recipients.
      raw: removeHeader(raw, "bcc"),
      messageId: parsed.messageId ?? "(none)",
      to,
      cc,
      bcc,
      subject: parsed.subject ?? "",
      attachmentNames: parsed.attachments.map((a) => a.filename ?? "attachment"),
    };
  }

  private async removeDraft(id: string): Promise<boolean> {
    try {
      const drafts = await this.compose.draftsPath();
      await this.mail.withMessage(
        id,
        async (box, summary) => {
          // withMessage may fall back to other folders by Message-ID; never delete outside Drafts.
          if (box.path !== drafts) throw new Error("matched message is not in the Drafts folder");
          await box.expunge([summary.uid]);
        },
        { writable: true },
      );
      return true;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "Could not remove the draft after sending");
      return false;
    }
  }
}

function addressesOf(obj: AddressObject | AddressObject[] | undefined): string[] {
  if (!obj) return [];
  const all = Array.isArray(obj) ? obj : [obj];
  return all.flatMap((o) =>
    o.value.flatMap((v) => (v.group ? v.group.map((g) => g.address ?? "") : [v.address ?? ""])),
  );
}

function unique(list: string[]): string[] {
  const seen = new Set<string>();
  return list.filter((a) => {
    const k = addressKey(a);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Drafts and sending against GreenMail. See the header of mail.test.ts for how to start it
 * (IMAP 3143, SMTP 3025). GreenMail has no STARTTLS and does not file sent mail, so this
 * proves the MIME, the SMTP envelope and delivery, not Bridge's TLS or Sent handling.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BridgeImapAdapter } from "../../src/adapters/imap.js";
import { BridgeSmtpAdapter } from "../../src/adapters/smtp.js";
import type { Config } from "../../src/config.js";
import { AttachmentPolicy } from "../../src/safety/attachments.js";
import { SendGuard } from "../../src/safety/sendGuard.js";
import { SendLog } from "../../src/safety/sendLog.js";
import { ComposeService } from "../../src/services/ComposeService.js";
import { FolderService } from "../../src/services/FolderService.js";
import { MailService } from "../../src/services/MailService.js";
import { SendService } from "../../src/services/SendService.js";
import { wipeAccount } from "./greenmail.js";

const host = process.env.GREENMAIL_HOST ?? "127.0.0.1";
const imapPort = Number(process.env.GREENMAIL_IMAP_PORT ?? 3143);
const smtpPort = Number(process.env.GREENMAIL_SMTP_PORT ?? 3025);
const me = "test@localhost";
const auth = { user: me, pass: "secret" };

const connect = async () => {
  const client = new ImapFlow({
    host,
    port: imapPort,
    secure: false,
    doSTARTTLS: false,
    auth,
    logger: false,
    disableAutoIdle: true,
  });
  client.on("error", () => undefined);
  await client.connect();
  return client;
};

const bridge: Config["bridge"] = {
  host,
  imapPort,
  smtpPort,
  username: me,
  password: "secret",
  certPinPath: "unused",
};

let dir: string;
let imap: BridgeImapAdapter;
let mail: MailService;
let compose: ComposeService;
let send: SendService;

async function inbox() {
  const r = await mail.search({ folder: "INBOX", limit: 50, offset: 0, snippets: false });
  return r.messages;
}

async function waitForInbox(count: number) {
  for (let i = 0; i < 40; i++) {
    const list = await inbox();
    if (list.length >= count) return list;
    await new Promise((r) => setTimeout(r, 250));
  }
  return inbox();
}

describe.skipIf(process.env.GREENMAIL !== "1")("write and send against GreenMail", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pmm-int-"));
    await wipeAccount(connect);
    imap = new BridgeImapAdapter(bridge, connect);
    // A plain-text connection to GreenMail, which has no TLS. Bridge always uses STARTTLS.
    const smtp = new BridgeSmtpAdapter(bridge, async () =>
      createTransport({
        host,
        port: smtpPort,
        secure: false,
        ignoreTLS: true,
        auth,
        logger: false,
      }),
    );
    const folders = new FolderService(imap);
    mail = new MailService(imap, folders, join(dir, "downloads"));
    compose = new ComposeService(
      imap,
      folders,
      mail,
      new AttachmentPolicy([join(dir, "attach")], [join(dir, "data")]),
      { fromAddress: me, selfAddresses: [me] },
    );
    const log = new SendLog(join(dir, "data", "send-log.jsonl"));
    send = new SendService(
      mail,
      compose,
      smtp,
      new SendGuard({ allow: true, allowlist: ["localhost"], maxPerHour: 50 }, log),
      log,
    );
    await imap.createMailbox("Drafts").catch(() => undefined); // may survive from an earlier run
  });

  afterAll(async () => {
    await imap.close();
    await wipeAccount(connect);
    await rm(dir, { recursive: true, force: true });
  });

  it("sends a message over SMTP and finds it over IMAP", async () => {
    const r = await send.send({
      to: [me],
      subject: "Integration hello",
      body: "Hello from the test",
    });
    expect(r.subject).toBe("Integration hello");
    const list = await waitForInbox(1);
    const got = list.find((m) => m.subject === "Integration hello");
    expect(got).toBeDefined();
    expect(got!.messageId).toBe(r.messageId.slice(1, -1));
    const full = await mail.getMessage(got!.id, { offset: 0, maxChars: 5000, includeQuoted: true });
    expect(full.body.text).toContain("Hello from the test");
  });

  it("replies in the thread with the right headers", async () => {
    const orig = (await waitForInbox(1)).find((m) => m.subject === "Integration hello");
    const r = await send.send({ mode: "reply", originalId: orig!.id, body: "Reply body" });
    expect(r.subject).toBe("Re: Integration hello");
    const list = await waitForInbox(2);
    const reply = list.find((m) => m.subject === "Re: Integration hello");
    expect(reply).toBeDefined();
    // GreenMail's ENVELOPE omits In-Reply-To, so read the parsed message.
    const full = await mail.getMessage(reply!.id, {
      offset: 0,
      maxChars: 5000,
      includeQuoted: true,
    });
    expect(full.summary.inReplyTo).toBe(orig!.messageId);
    expect(full.summary.references).toContain(orig!.messageId);
    expect(full.body.text).toContain("> Hello from the test");
    const thread = await mail.getThread(reply!.id, { maxChars: 2000 });
    expect(thread.length).toBeGreaterThanOrEqual(2);
  });

  it("saves a draft with \\Draft, then sends it and removes it", async () => {
    const draft = await compose.createDraft({
      to: [me],
      subject: "Draft flow",
      body: "From a draft",
    });
    expect(draft.folder.toLowerCase()).toContain("draft");
    const client = await connect();
    try {
      const lock = await client.getMailboxLock(draft.folder);
      try {
        const m = await client.fetchOne("1", { flags: true }, { uid: false });
        expect(m && [...(m.flags ?? [])]).toContain("\\Draft");
      } finally {
        lock.release();
      }
    } finally {
      await client.logout();
    }
    const r = await send.send({ draftId: draft.id });
    expect(r.draftRemoved).toBe(true);
    const list = await waitForInbox(3);
    expect(list.some((m) => m.subject === "Draft flow")).toBe(true);
    await imap.withMailbox(draft.folder, async (box) => {
      expect(box.exists).toBe(0);
    });
  });

  it("refuses recipients outside the allow list without sending", async () => {
    const before = (await inbox()).length;
    await expect(send.send({ to: ["x@evil.example"], subject: "no", body: "no" })).rejects.toThrow(
      /allow list/,
    );
    expect((await inbox()).length).toBe(before);
  });
});

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentPolicy } from "../../src/safety/attachments.js";
import { SendGuard, type SendPolicy } from "../../src/safety/sendGuard.js";
import { SendLog } from "../../src/safety/sendLog.js";
import { ComposeService } from "../../src/services/ComposeService.js";
import { FolderService } from "../../src/services/FolderService.js";
import { MailService } from "../../src/services/MailService.js";
import { SendService } from "../../src/services/SendService.js";
import { encodeMessageId } from "../../src/util/ids.js";
import { FakeImap } from "./fakeImap.js";
import { FakeSmtp } from "./fakeSmtp.js";

export const ME = "me@proton.me";

export const ORIGINAL = [
  "From: Alice <alice@example.com>",
  "To: Me <me@proton.me>, Bob <bob@example.com>",
  "Cc: Carol <carol@example.org>",
  "Subject: Lunch?",
  "Message-ID: <orig-1@example.com>",
  "References: <r0@example.com> <r1@example.com>",
  "Date: Mon, 01 Dec 2026 09:00:00 +0000",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi,",
  "free on Friday?",
  "",
  "On Sun, Dec 1 someone wrote:",
  "> older text",
  "",
].join("\r\n");

export interface Fixture {
  imap: FakeImap;
  smtp: FakeSmtp;
  compose: ComposeService;
  send: SendService;
  log: SendLog;
  dir: string;
  allowedDir: string;
  originalId: string;
  policy: SendPolicy;
  idOf(path: string, messageId: string): string;
  attach(name: string, content: string | Buffer): Promise<string>;
}

export async function fixture(
  overrides: Partial<SendPolicy> = {},
  options: { fromAddress?: string | undefined; source?: string } = {},
): Promise<Fixture> {
  const imap = new FakeImap();
  imap.addBox("INBOX", "\\Inbox");
  imap.addBox("Drafts", "\\Drafts");
  imap.addBox("Sent", "\\Sent");
  imap.add("INBOX", "orig-1@example.com", "Lunch?", [], Buffer.from(options.source ?? ORIGINAL));
  const dir = await mkdtemp(join(tmpdir(), "pmm-write-"));
  const allowedDir = join(dir, "attach");
  await mkdir(allowedDir);
  const folders = new FolderService(imap);
  const mail = new MailService(imap, folders, join(dir, "downloads"));
  const compose = new ComposeService(
    imap,
    folders,
    mail,
    new AttachmentPolicy([allowedDir], [join(dir, "data")]),
    {
      fromAddress: "fromAddress" in options ? options.fromAddress : ME,
      selfAddresses: [ME],
      now: () => new Date("2026-12-10T12:00:00Z"),
    },
  );
  const policy: SendPolicy = { allow: true, allowlist: [], maxPerHour: 10, ...overrides };
  const log = new SendLog(join(dir, "data", "send-log.jsonl"));
  const smtp = new FakeSmtp();
  const send = new SendService(mail, compose, smtp, new SendGuard(policy, log), log);
  const idOf = (path: string, messageId: string) =>
    encodeMessageId({ path, uidValidity: "100", uid: 1, messageId });
  return {
    imap,
    smtp,
    compose,
    send,
    log,
    dir,
    allowedDir,
    originalId: idOf("INBOX", "orig-1@example.com"),
    policy,
    idOf,
    async attach(name, content) {
      const p = join(allowedDir, name);
      await writeFile(p, content);
      return p;
    },
  };
}

/** Header value from a raw message, unfolded. */
export function header(raw: Buffer | string, name: string): string | undefined {
  const text = raw
    .toString()
    .split(/\r?\n\r?\n/)[0]!
    .replace(/\r?\n[ \t]+/g, " ");
  return new RegExp(`^${name}:\\s*(.*)$`, "im").exec(text)?.[1];
}

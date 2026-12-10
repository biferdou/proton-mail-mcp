/**
 * Organize tools against GreenMail. See the header of mail.test.ts for how to start it.
 *
 * GreenMail is a plain IMAP server, not Proton Bridge: it proves the IMAP commands
 * (flags, UID EXPUNGE, COPY/MOVE, COPYUID) behave as the services expect. It cannot
 * prove how Bridge maps Labels/ copies and deletions onto Proton labels.
 */
import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BridgeImapAdapter } from "../../src/adapters/imap.js";
import type { Config } from "../../src/config.js";
import { FolderService } from "../../src/services/FolderService.js";
import { MailService } from "../../src/services/MailService.js";
import { OrganizeService } from "../../src/services/OrganizeService.js";
import { formatBatch } from "../../src/tools/organize.js";
import { wipeAccount } from "./greenmail.js";
import { decodeMessageId } from "../../src/util/ids.js";

const host = process.env.GREENMAIL_HOST ?? "127.0.0.1";
const port = Number(process.env.GREENMAIL_IMAP_PORT ?? 3143);
const auth = { user: "test@localhost", pass: "secret" };

const connect = async () => {
  const client = new ImapFlow({
    host,
    port,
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

const msg = (n: string, subject: string) =>
  `From: Shop <shop@example.com>\r\nTo: test@localhost\r\nSubject: ${subject}\r\nDate: Mon, 01 Dec 2026 09:00:00 +0000\r\nMessage-ID: <${n}@example.com>\r\n\r\nBody of ${n}\r\n`;

describe.skipIf(process.env.GREENMAIL !== "1")("organize against GreenMail", () => {
  let admin: ImapFlow;
  let imap: BridgeImapAdapter;
  let mail: MailService;
  let svc: OrganizeService;
  // Mailbox paths. GreenMail separates levels with ".", Bridge with "/".
  let W = "";
  let LI = "";
  let LT = "";
  let LR = "";
  let FC = "";
  let FCA = "";

  /** Messages in a mailbox as [Message-ID, flags], read through a separate connection. */
  const contents = async (path: string) => {
    const lock = await admin.getMailboxLock(path, { readOnly: true });
    try {
      const out: { id: string; flags: string[]; uid: number }[] = [];
      for await (const m of admin.fetch("1:*", { envelope: true, flags: true, uid: true })) {
        if (!m.envelope) continue; // a flag update pushed by the server, not a message

        out.push({
          id: (m.envelope?.messageId ?? "").replace(/@example\.com|[<>]/g, ""),
          flags: [...(m.flags ?? [])].filter((f) => f !== "\\Recent").sort(),
          uid: m.uid,
        });
      }
      return out;
    } catch {
      return [];
    } finally {
      lock.release();
    }
  };
  const ids = async (path: string) => (await contents(path)).map((m) => m.id).sort();

  const idFor = async (path: string, n: string) => {
    const found = await mail.search({
      folder: path,
      subject: n,
      limit: 5,
      offset: 0,
      snippets: false,
    });
    return found.messages[0]!.id;
  };

  beforeAll(async () => {
    await wipeAccount(connect);
    admin = await connect();
    const d = (await admin.list())[0]?.delimiter ?? "/";
    [W, LI, LT, LR, FC, FCA] = [
      `Folders${d}Work`,
      `Labels${d}Invoices`,
      `Labels${d}Tax`,
      `Labels${d}Receipts`,
      `Folders${d}Clients`,
      `Folders${d}Clients${d}Acme`,
    ];
    for (const p of ["Archive", "Trash", W, LI, LT]) {
      await admin.mailboxCreate(p).catch(() => undefined);
    }
    await admin.append("INBOX", msg("one", "Invoice one"), [], new Date("2026-12-01T09:00:00Z"));
    await admin.append("INBOX", msg("two", "Invoice two"), [], new Date("2026-12-02T09:00:00Z"));
    await admin.append("INBOX", msg("three", "Chat three"), [], new Date("2026-12-03T09:00:00Z"));
    // Mail the code must never expunge by accident: flagged \Deleted but not ours to remove.
    await admin.append("Archive", msg("old", "Old stuff"), ["\\Deleted"]);

    imap = new BridgeImapAdapter({ host, imapPort: port } as Config["bridge"], connect);
    const folders = new FolderService(imap);
    mail = new MailService(imap, folders, "/tmp");
    svc = new OrganizeService(imap, folders, mail);
  });

  afterAll(async () => {
    await imap?.close();
    await admin?.logout();
    await wipeAccount(connect);
  });

  it("marks read and starred, changing nothing else", async () => {
    const id = await idFor("INBOX", "Invoice one");
    const before = await contents("INBOX");
    const [r] = await svc.mark([id], { read: true, starred: true });
    expect(r!.ok).toBe(true);
    const after = await contents("INBOX");
    const one = after.find((m) => m.id === "one")!;
    expect(one.flags).toEqual(["\\Flagged", "\\Seen"]);
    expect(after.filter((m) => m.id !== "one")).toEqual(before.filter((m) => m.id !== "one"));
    expect(after.map((m) => m.uid)).toEqual(before.map((m) => m.uid));

    await svc.mark([id], { read: false, starred: false });
    expect((await contents("INBOX")).find((m) => m.id === "one")!.flags).toEqual([]);
  });

  it("does not mark mail read just by reading it for a lookup", async () => {
    const id = await idFor("INBOX", "Chat three");
    await svc.mark([id, "bogus"], { starred: true });
    expect((await contents("INBOX")).find((m) => m.id === "three")!.flags).toEqual(["\\Flagged"]);
  });

  it("creates a label and a folder and lists them straight away", async () => {
    const folders = new FolderService(imap);
    await folders.listFolders();
    const s = new OrganizeService(imap, folders, mail);
    expect(await s.createLabel("Receipts")).toEqual({ path: LR, created: true });
    expect(await s.createLabel("receipts")).toMatchObject({ created: false });
    expect(await s.createFolder("Clients")).toEqual({ path: FC, created: true });
    expect(await s.createFolder("Acme", "Clients")).toMatchObject({
      path: FCA,
      created: true,
    });
    const paths = (await folders.listFolders()).map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([LR, FC, FCA]));
  });

  it("applies and removes labels without moving or deleting the message", async () => {
    const id = await idFor("INBOX", "Invoice two");
    const [applied] = await svc.applyLabels([id], ["Invoices", "Tax"]);
    expect(applied!.detail).toBe("labeled Invoices, Tax");
    expect(await ids(LI)).toEqual(["two"]);
    expect(await ids(LT)).toEqual(["two"]);
    expect(await ids("INBOX")).toContain("two");

    const [again] = await svc.applyLabels([id], ["Invoices"]);
    expect(again!.detail).toBe("already had Invoices");
    expect(await ids(LI)).toEqual(["two"]);

    // A second message in the label must survive removing the first one's label.
    const one = await idFor("INBOX", "Invoice one");
    await svc.applyLabels([one], ["Invoices"]);
    const [removed] = await svc.removeLabels([id], ["Invoices"]);
    expect(removed!.detail).toBe("removed label Invoices");
    expect(await ids(LI)).toEqual(["one"]);
    expect(await ids(LT)).toEqual(["two"]);
    expect(await ids("INBOX")).toEqual(["one", "three", "two"]);
    // Other \Deleted mail elsewhere was not expunged.
    expect(await ids("Archive")).toEqual(["old"]);
  });

  it("expunges only the targeted UID, leaving other \\Deleted mail in the same folder", async () => {
    await admin.append(LT, msg("bystander", "Bystander"), ["\\Deleted"]);
    const id = await idFor("INBOX", "Invoice two");
    await svc.removeLabels([id], ["Tax"]);
    expect(await ids(LT)).toEqual(["bystander"]);
  });

  it("moves to Archive, Trash and a folder, with usable new ids", async () => {
    const one = await idFor("INBOX", "Invoice one");
    const { results } = await svc.move([one, "not-an-id"], "archive");
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    const newId = results[0]!.newId;
    expect(newId).toBeDefined();
    expect(decodeMessageId(newId!).path).toBe("Archive");
    expect(await ids("Archive")).toContain("one");
    expect(await ids("INBOX")).not.toContain("one");
    expect(await ids("Archive")).toContain("old"); // the \Deleted bystander is still there

    const full = await mail.getMessage(newId!, { offset: 0, maxChars: 500, includeQuoted: false });
    expect(full.summary.subject).toBe("Invoice one");

    const trash = await svc.move([await idFor("INBOX", "Invoice two")], "trash");
    expect(trash.results[0]!.ok).toBe(true);
    expect(await ids("Trash")).toEqual(["two"]);

    const work = await svc.move([await idFor("INBOX", "Chat three")], W);
    expect(work.results[0]!.ok).toBe(true);
    expect(await ids(W)).toEqual(["three"]);
    expect(formatBatch("move_messages", work.results)).toContain("new id: m1_");
  });

  it("still finds a message by its old id after a move", async () => {
    // "Invoice one" moved to Archive above; the original id points at INBOX.
    const [r] = await svc.mark(
      [
        `m1_${Buffer.from(JSON.stringify(["INBOX", "1", 1, "one@example.com"]), "utf8").toString("base64url")}`,
      ],
      { read: true },
    );
    expect(r!.ok).toBe(true);
    expect((await contents("Archive")).find((m) => m.id === "one")!.flags).toContain("\\Seen");
  });
});

/**
 * Contacts and calendar against a real IMAP server (GreenMail). Start it as described in
 * mail.test.ts, then: npm run test:integration
 */
import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BridgeImapAdapter } from "../../src/adapters/imap.js";
import type { Config } from "../../src/config.js";
import { CalendarService } from "../../src/services/CalendarService.js";
import { ContactService } from "../../src/services/ContactService.js";
import { FolderService } from "../../src/services/FolderService.js";
import { formatEvents, resolveRange } from "../../src/tools/calendar.js";
import { formatContacts } from "../../src/tools/contacts.js";
import { wipeAccount } from "./greenmail.js";

const host = process.env.GREENMAIL_HOST ?? "127.0.0.1";
const port = Number(process.env.GREENMAIL_IMAP_PORT ?? 3143);
const connect = async () => {
  const client = new ImapFlow({
    host,
    port,
    secure: false,
    doSTARTTLS: false,
    auth: { user: "test@localhost", pass: "secret" },
    logger: false,
    disableAutoIdle: true,
  });
  client.on("error", () => undefined);
  await client.connect();
  return client;
};

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const DAY = 86_400_000;
const daysFromNow = (n: number) => new Date(Date.now() + n * DAY);
const ymd = (d: Date) => d.toISOString().slice(0, 10).replaceAll("-", "");
const rfcDate = (d: Date) => d.toUTCString().replace("GMT", "+0000");

const ics = (method: string, seq: number, title: string, day: Date, hour = 10) =>
  crlf(`BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
METHOD:${method}
BEGIN:VEVENT
UID:planning-1@example.com
SEQUENCE:${seq}
SUMMARY:${title}
DTSTART:${ymd(day)}T${String(hour).padStart(2, "0")}0000Z
DURATION:PT1H
END:VEVENT
END:VCALENDAR
`);

function invite(id: string, subject: string, sent: Date, calendar: string): string {
  return crlf(`From: Alice Example <alice@example.com>
To: test@localhost
Subject: ${subject}
Date: ${rfcDate(sent)}
Message-ID: <${id}@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8

You are invited.
--b1
Content-Type: text/calendar; charset=utf-8; method=REQUEST
Content-Transfer-Encoding: base64

${Buffer.from(calendar)
  .toString("base64")
  .replace(/(.{76})/g, "$1\r\n")}
--b1
Content-Type: application/octet-stream; name="notes.ics"
Content-Disposition: attachment; filename="notes.ics"

${crlf(`BEGIN:VCALENDAR
BEGIN:VEVENT
UID:attached-1@example.com
SUMMARY:Attached file event
DTSTART;VALUE=DATE:${ymd(daysFromNow(4))}
END:VEVENT
END:VCALENDAR`)}
--b1--
`);
}

describe.skipIf(process.env.GREENMAIL !== "1")("contacts and calendar against GreenMail", () => {
  let admin: ImapFlow;
  let imap: BridgeImapAdapter;
  let folders: FolderService;

  beforeAll(async () => {
    await wipeAccount(connect);
    admin = await connect();
    await admin.mailboxCreate("Sent").catch(() => undefined);
    const day = daysFromNow(2);
    const mail = (from: string, to: string, subject: string) =>
      crlf(`From: ${from}
To: ${to}
Subject: ${subject}
Date: ${rfcDate(daysFromNow(-3))}
Message-ID: <${subject.replace(/\W/g, "")}@example.com>

hi
`);
    await admin.append(
      "Sent",
      mail("test@localhost", "Sara Lopez <sara@example.com>", "Hello Sara"),
      ["\\Seen"],
      daysFromNow(-3),
    );
    await admin.append(
      "Sent",
      mail("test@localhost", "Sara Lopez <sara@example.com>", "Again Sara"),
      ["\\Seen"],
      daysFromNow(-2),
    );
    await admin.append(
      "INBOX",
      mail("Shop <no-reply@shop.example>", "test@localhost", "Sale"),
      [],
      daysFromNow(-1),
    );
    await admin.append(
      "INBOX",
      mail("Sam Spade <sam@example.org>", "test@localhost", "Case"),
      [],
      daysFromNow(-4),
    );
    await admin.append(
      "INBOX",
      invite("inv-1", "Invitation: Planning", daysFromNow(-10), ics("REQUEST", 0, "Planning", day)),
      [],
      daysFromNow(-10),
    );
    await admin.append(
      "INBOX",
      invite(
        "inv-2",
        "Updated invitation: Planning",
        daysFromNow(-5),
        ics("REQUEST", 1, "Planning (moved)", day, 15),
      ),
      [],
      daysFromNow(-5),
    );

    imap = new BridgeImapAdapter({ host, imapPort: port } as Config["bridge"], connect);
    folders = new FolderService(imap);
  });

  afterAll(async () => {
    await imap?.close();
    await admin?.logout();
  });

  it("finds a person from Sent and ranks the shop sender last", async () => {
    const contacts = new ContactService(imap, folders, ["test@localhost"]);
    const r = await contacts.search("sara", 5);
    expect(r.contacts).toHaveLength(1);
    expect(r.contacts[0]).toMatchObject({
      name: "Sara Lopez",
      address: "sara@example.com",
      sentCount: 2,
    });
    const all = (await contacts.search("", 10)).contacts.map((c) => c.address);
    expect(all).toEqual([
      "sara@example.com",
      "alice@example.com", // two invites
      "sam@example.org",
      "no-reply@shop.example",
    ]);
    expect(formatContacts("sara", r)).toContain("Sara Lopez <sara@example.com>");
  });

  it("lists invites using the latest sequence, and reads an .ics attachment", async () => {
    const calendar = new CalendarService(imap, folders);
    const range = {
      ...resolveRange(
        { from: ymd(daysFromNow(0)).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3"), timezone: "UTC" },
        Date.now(),
      ),
      limit: 20,
    };
    const list = await calendar.list(range);
    expect(list.events.map((e) => e.title)).toEqual(["Planning (moved)", "Attached file event"]);
    expect(list.events[0]?.startMs).toBe(
      Date.parse(`${daysFromNow(2).toISOString().slice(0, 10)}T15:00:00Z`),
    );
    expect(list.scan.invites).toBe(4); // two messages, each with two calendar parts
    expect(formatEvents(list, range)).toContain("Planning (moved)");
  });
});

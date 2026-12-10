import { rm } from "node:fs/promises";
import { simpleParser } from "mailparser";
import { afterEach, describe, expect, it } from "vitest";
import { prefixSubject } from "../../src/services/ComposeService.js";
import { formatDraft } from "../../src/tools/write.js";
import { decodeMessageId, encodeMessageId } from "../../src/util/ids.js";
import { fixture, header, ME, ORIGINAL, type Fixture } from "./writeFixture.js";

let fx: Fixture;
afterEach(async () => {
  if (fx) await rm(fx.dir, { recursive: true, force: true });
});

describe("prefixSubject", () => {
  it("adds Re: and Fwd: once", () => {
    expect(prefixSubject("reply", "Lunch?")).toBe("Re: Lunch?");
    expect(prefixSubject("reply", "RE: Lunch?")).toBe("RE: Lunch?");
    expect(prefixSubject("reply", "re : Lunch?")).toBe("re : Lunch?");
    expect(prefixSubject("forward", "Lunch?")).toBe("Fwd: Lunch?");
    expect(prefixSubject("forward", "FW: Lunch?")).toBe("FW: Lunch?");
    expect(prefixSubject("forward", "Fwd: Lunch?")).toBe("Fwd: Lunch?");
    expect(prefixSubject("reply", "Lunch\r\nBcc: x@y.com")).toBe("Re: Lunch Bcc: x@y.com");
  });
});

describe("new messages", () => {
  it("builds a plain message from the configured address", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      {
        to: ["Sam <sam@example.com>"],
        cc: ["cc@example.com"],
        subject: "Héllo",
        body: "Line 1\r\nLine 2",
      },
      { keepBcc: false },
    );
    const parsed = await simpleParser(m.raw);
    expect(parsed.from?.value[0]?.address).toBe(ME);
    expect(parsed.to).toMatchObject({ value: [{ name: "Sam", address: "sam@example.com" }] });
    expect(parsed.subject).toBe("Héllo");
    expect(parsed.text?.trim()).toBe("Line 1\nLine 2");
    expect(parsed.messageId).toBe(m.messageId);
    expect(header(m.raw, "In-Reply-To")).toBeUndefined();
    expect(header(m.raw, "References")).toBeUndefined();
  });

  it("requires a subject, a body and a recipient", async () => {
    fx = await fixture();
    const c = (i: object) => fx.compose.compose(i, { keepBcc: false });
    await expect(c({ to: ["a@b.com"], body: "x" })).rejects.toThrow(/needs a subject/);
    await expect(c({ to: ["a@b.com"], subject: "s" })).rejects.toThrow(/needs a body/);
    await expect(c({ subject: "s", body: "x" })).rejects.toThrow(/no recipients/);
    await expect(
      c({ to: ["a@b.com"], subject: "s", body: "x", originalId: "m1_x" }),
    ).rejects.toThrow(/only used with mode/);
    await expect(c({ mode: "reply", to: ["a@b.com"], subject: "s", body: "x" })).rejects.toThrow(
      /needs original_id/,
    );
  });

  it("rejects header injection in subject, names and addresses", async () => {
    fx = await fixture();
    const c = (i: object) => fx.compose.compose({ body: "x", ...i }, { keepBcc: false });
    await expect(c({ to: ["a@b.com"], subject: "Hi\r\nBcc: evil@x.com" })).rejects.toThrow(
      /line break/,
    );
    await expect(c({ to: ["a@b.com"], subject: "Hi\nX-Evil: 1" })).rejects.toThrow(/line break/);
    await expect(c({ to: ["a@b.com\r\nBcc: evil@x.com"], subject: "s" })).rejects.toThrow(
      /control character/,
    );
    await expect(c({ to: ["Sam\r\nBcc: e@x.com <a@b.com>"], subject: "s" })).rejects.toThrow();
    await expect(c({ to: ["a@b.com"], cc: ["x@y.com\n"], subject: "s" })).rejects.toThrow();
    await expect(c({ to: ["a@b.com"], bcc: ["x@y.com\r"], subject: "s" })).rejects.toThrow();
  });

  it("cannot be told to send from another address", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      {
        to: ["a@b.com"],
        subject: "s",
        body: "x",
        from: "ceo@bank.com",
        sender: "x@y.com",
      } as never,
      { keepBcc: false },
    );
    expect(m.from).toBe(ME);
    expect(header(m.raw, "From")).toBe(ME);
    expect(header(m.raw, "Sender")).toBeUndefined();
  });

  it("explains when there is no address to send from", async () => {
    fx = await fixture({}, { fromAddress: undefined });
    await expect(
      fx.compose.compose({ to: ["a@b.com"], subject: "s", body: "x" }, { keepBcc: false }),
    ).rejects.toThrow(/not an email address/);
  });
});

describe("replies", () => {
  it("replies to the sender with threading headers, subject prefix and quote", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      { mode: "reply", originalId: fx.originalId, body: "Yes, noon works." },
      { keepBcc: false },
    );
    expect(m.to.map((x) => x.address)).toEqual(["alice@example.com"]);
    expect(m.cc).toEqual([]);
    expect(m.subject).toBe("Re: Lunch?");
    expect(header(m.raw, "In-Reply-To")).toBe("<orig-1@example.com>");
    expect(header(m.raw, "References")).toBe(
      "<r0@example.com> <r1@example.com> <orig-1@example.com>",
    );
    expect(m.text).toContain("Yes, noon works.");
    expect(m.text).toContain("wrote:\n> Hi,\n> free on Friday?");
    // Older quoted replies are trimmed from the quote.
    expect(m.text).not.toContain("older text");
  });

  it("prefers Reply-To", async () => {
    fx = await fixture(
      {},
      {
        source: ORIGINAL.replace(
          "Subject: Lunch?",
          "Reply-To: lists@example.net\r\nSubject: Lunch?",
        ),
      },
    );
    const m = await fx.compose.compose(
      { mode: "reply", originalId: fx.originalId, body: "ok" },
      { keepBcc: false },
    );
    expect(m.to.map((x) => x.address)).toEqual(["lists@example.net"]);
  });

  it("reply_all adds the others and leaves me out", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      { mode: "reply_all", originalId: fx.originalId, body: "ok", cc: ["extra@example.com"] },
      { keepBcc: false },
    );
    expect(m.to.map((x) => x.address)).toEqual(["alice@example.com"]);
    expect(m.cc.map((x) => x.address)).toEqual([
      "bob@example.com",
      "carol@example.org",
      "extra@example.com",
    ]);
    expect([...m.to, ...m.cc].some((x) => x.address === ME)).toBe(false);
  });

  it("replying to my own message goes to its recipients", async () => {
    fx = await fixture(
      {},
      { source: ORIGINAL.replace("From: Alice <alice@example.com>", "From: Me <me@proton.me>") },
    );
    const m = await fx.compose.compose(
      { mode: "reply", originalId: fx.originalId, body: "ping" },
      { keepBcc: false },
    );
    expect(m.to.map((x) => x.address)).toEqual(["bob@example.com"]);
  });

  it("quote: false leaves the original out", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      { mode: "reply", originalId: fx.originalId, body: "short", quote: false },
      { keepBcc: false },
    );
    expect(m.text).toBe("short");
  });

  it("keeps an explicit subject and drops unsafe addresses read from the email", async () => {
    fx = await fixture(
      {},
      {
        source: ORIGINAL.replace(
          "From: Alice <alice@example.com>",
          'From: "boss@bank.com" <alice@example.com>',
        ).replace("Cc: Carol <carol@example.org>", "Cc: weird@@example.org"),
      },
    );
    const m = await fx.compose.compose(
      { mode: "reply_all", originalId: fx.originalId, body: "ok", subject: "Custom" },
      { keepBcc: false },
    );
    expect(m.subject).toBe("Custom");
    // The display name that contains an address is dropped, the address kept.
    expect(m.to).toEqual([{ address: "alice@example.com" }]);
    expect(m.cc.map((x) => x.address)).toEqual(["bob@example.com"]);
  });

  it("has no threading headers when the original has no Message-ID", async () => {
    fx = await fixture({}, { source: ORIGINAL.replace(/Message-ID:.*\r\n/, "") });
    const bare = encodeMessageId({ path: "INBOX", uidValidity: "100", uid: 1 });
    const m = await fx.compose.compose(
      { mode: "reply", originalId: bare, body: "ok" },
      { keepBcc: false },
    );
    expect(header(m.raw, "In-Reply-To")).toBeUndefined();
    expect(header(m.raw, "References")).toBeUndefined();
  });

  it("caps a very long References chain, keeping the first and the original", async () => {
    const refs = Array.from({ length: 40 }, (_, i) => `<r${i}@x.com>`).join(" ");
    fx = await fixture(
      {},
      { source: ORIGINAL.replace(/References:.*\r\n/, `References: ${refs}\r\n`) },
    );
    const m = await fx.compose.compose(
      { mode: "reply", originalId: fx.originalId, body: "ok" },
      { keepBcc: false },
    );
    const list = header(m.raw, "References")!.split(" ");
    expect(list).toHaveLength(20);
    expect(list[0]).toBe("<r0@x.com>");
    expect(list.at(-2)).toBe("<r39@x.com>");
    expect(list.at(-1)).toBe("<orig-1@example.com>");
  });
});

describe("forwards", () => {
  it("forwards with a Fwd: subject, the original text and no threading headers", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      { mode: "forward", originalId: fx.originalId, to: ["dan@example.com"], body: "FYI" },
      { keepBcc: false },
    );
    expect(m.subject).toBe("Fwd: Lunch?");
    expect(m.text).toContain("FYI");
    expect(m.text).toContain("---------- Forwarded message ----------");
    expect(m.text).toContain("From: Alice <alice@example.com>");
    expect(m.text).toContain("free on Friday?");
    expect(header(m.raw, "In-Reply-To")).toBeUndefined();
    expect(m.to.map((x) => x.address)).toEqual(["dan@example.com"]);
  });

  it("needs a recipient", async () => {
    fx = await fixture();
    await expect(
      fx.compose.compose(
        { mode: "forward", originalId: fx.originalId, body: "x" },
        { keepBcc: false },
      ),
    ).rejects.toMatchObject({ hint: expect.stringMatching(/who to forward it to/) });
  });

  it("includes the original's attachments on request, not otherwise", async () => {
    const withAtt = [
      "From: Alice <alice@example.com>",
      "To: me@proton.me",
      "Subject: Report",
      "Message-ID: <att-1@example.com>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/plain",
      "",
      "See attached.",
      "--b1",
      'Content-Type: text/csv; name="data.csv"',
      'Content-Disposition: attachment; filename="data.csv"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("a,b\n1,2\n").toString("base64"),
      "--b1--",
      "",
    ].join("\r\n");
    fx = await fixture({}, { source: withAtt });
    const base = {
      mode: "forward" as const,
      originalId: fx.idOf("INBOX", "att-1@example.com"),
      to: ["d@example.com"],
      body: "FYI",
    };
    const without = await fx.compose.compose(base, { keepBcc: false });
    expect(without.attachmentNames).toEqual([]);
    const withIt = await fx.compose.compose(
      { ...base, includeOriginalAttachments: true },
      { keepBcc: false },
    );
    expect(withIt.attachmentNames).toEqual(["data.csv"]);
    const parsed = await simpleParser(withIt.raw);
    expect(parsed.attachments[0]?.content.toString()).toBe("a,b\n1,2\n");
    await expect(
      fx.compose.compose(
        { ...base, mode: "reply", includeOriginalAttachments: true },
        { keepBcc: false },
      ),
    ).rejects.toThrow(/only applies when forwarding/);
  });
});

describe("attachments from local files", () => {
  it("attaches allowed files and refuses others", async () => {
    fx = await fixture();
    const p = await fx.attach("note.txt", "hello");
    const m = await fx.compose.compose(
      { to: ["a@b.com"], subject: "s", body: "x", attachments: [p] },
      { keepBcc: false },
    );
    expect(m.attachmentNames).toEqual(["note.txt"]);
    expect((await simpleParser(m.raw)).attachments[0]?.content.toString()).toBe("hello");
    await expect(
      fx.compose.compose(
        { to: ["a@b.com"], subject: "s", body: "x", attachments: ["/etc/passwd"] },
        { keepBcc: false },
      ),
    ).rejects.toThrow(/outside the folders|does not exist/);
  });

  it("does not let the composer read files or URLs by itself", async () => {
    fx = await fixture();
    const m = await fx.compose.compose(
      { to: ["a@b.com"], subject: "s", body: "{{ path: /etc/passwd }}" },
      { keepBcc: false },
    );
    expect(m.raw.toString()).not.toContain("root:");
  });
});

describe("drafts", () => {
  it("saves into Drafts with \\Draft, keeps Bcc and returns a usable id", async () => {
    fx = await fixture();
    const r = await fx.compose.createDraft({
      to: ["a@b.com"],
      bcc: ["hidden@b.com"],
      subject: "Plan",
      body: "text",
    });
    expect(r.folder).toBe("Drafts");
    const [stored] = fx.imap.appends;
    expect(stored!.path).toBe("Drafts");
    expect(stored!.flags).toContain("\\Draft");
    expect(header(stored!.source, "Bcc")).toBe("hidden@b.com");
    const ref = decodeMessageId(r.id);
    expect(ref).toMatchObject({ path: "Drafts", messageId: r.message.messageId.slice(1, -1) });
    expect(fx.smtp.sent).toEqual([]);
  });

  it("still returns an id when the server does not report the new UID", async () => {
    fx = await fixture();
    fx.imap.reportAppendUid = false;
    const r = await fx.compose.createDraft({ to: ["a@b.com"], subject: "s", body: "x" });
    expect(decodeMessageId(r.id).path).toBe("Drafts");
  });

  it("works while sending is disabled", async () => {
    fx = await fixture({ allow: false });
    await expect(
      fx.compose.createDraft({ to: ["a@b.com"], subject: "s", body: "x" }),
    ).resolves.toBeDefined();
  });

  it("formats the result inside an untrusted block and says nothing was sent", async () => {
    fx = await fixture();
    const r = await fx.compose.createDraft({
      mode: "reply_all",
      originalId: fx.originalId,
      body: "ok",
    });
    const text = formatDraft(r);
    expect(text).toContain("Nothing has been sent.");
    expect(text).toContain(`draft_id: ${r.id}`);
    expect(text).toMatch(
      /<<<EMAIL_CONTENT [0-9a-f]+>>>[\s\S]*alice@example.com[\s\S]*<<<END_EMAIL/,
    );
    expect(text.indexOf("draft_id")).toBeLessThan(text.indexOf("<<<EMAIL_CONTENT"));
  });
});

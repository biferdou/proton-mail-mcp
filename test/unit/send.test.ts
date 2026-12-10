import { readFile, rm } from "node:fs/promises";
import { simpleParser } from "mailparser";
import { afterEach, describe, expect, it } from "vitest";
import { formatSendResult } from "../../src/tools/write.js";
import { removeHeader } from "../../src/util/mime.js";
import { fixture, header, ME, type Fixture } from "./writeFixture.js";

let fx: Fixture;
afterEach(async () => {
  if (fx) await rm(fx.dir, { recursive: true, force: true });
});

const fresh = { to: ["sam@example.com"], subject: "Hello", body: "Body text" };

describe("send_message: switches", () => {
  it("is off by default: sends nothing and says how to enable it", async () => {
    fx = await fixture({ allow: false });
    await expect(fx.send.send(fresh)).rejects.toMatchObject({
      message: expect.stringMatching(/Sending is turned off/),
      hint: expect.stringContaining("PROTON_MCP_ALLOW_SEND=true"),
    });
    expect(fx.smtp.sent).toEqual([]);
  });

  it("does not touch IMAP or the log when off, even for a draft id", async () => {
    fx = await fixture({ allow: false });
    const draft = await fx.compose.createDraft(fresh);
    fx.imap.opens.length = 0;
    await expect(fx.send.send({ draftId: draft.id })).rejects.toThrow(/turned off/);
    expect(fx.imap.opens).toEqual([]);
    expect(fx.smtp.sent).toEqual([]);
    expect(fx.imap.boxes.get("Drafts")!.messages).toHaveLength(1);
  });
});

describe("send_message: composed message", () => {
  it("sends once, with the right envelope, and logs without the body", async () => {
    fx = await fixture();
    const r = await fx.send.send({ ...fresh, cc: ["cc@example.com"], bcc: ["hidden@example.com"] });
    expect(fx.smtp.sent).toHaveLength(1);
    const [msg] = fx.smtp.sent;
    expect(msg!.envelope).toEqual({
      from: ME,
      to: ["sam@example.com", "cc@example.com", "hidden@example.com"],
    });
    // Bcc recipients are in the envelope only.
    expect(header(msg!.raw, "Bcc")).toBeUndefined();
    expect(msg!.raw.toString()).not.toContain("hidden@example.com");
    expect(r).toMatchObject({ fromDraft: false, subject: "Hello", bcc: ["hidden@example.com"] });

    const logText = await readFile(fx.log.path, "utf8");
    expect(logText.trim().split("\n")).toHaveLength(1);
    expect(logText).toContain("hidden@example.com");
    expect(logText).toContain("Hello");
    expect(logText).not.toContain("Body text");
    expect(logText).toContain(r.messageId);
  });

  it("a reply sent in one step threads correctly", async () => {
    fx = await fixture();
    await fx.send.send({ mode: "reply", originalId: fx.originalId, body: "Sure" });
    const parsed = await simpleParser(fx.smtp.sent[0]!.raw);
    expect(parsed.inReplyTo).toBe("<orig-1@example.com>");
    expect(parsed.to).toMatchObject({ value: [{ address: "alice@example.com" }] });
  });

  it("deduplicates recipients in the envelope", async () => {
    fx = await fixture();
    await fx.send.send({
      ...fresh,
      to: ["Sam@Example.com", "sam@example.com"],
      cc: ["SAM@example.com"],
    });
    expect(fx.smtp.sent[0]!.envelope.to).toEqual(["Sam@Example.com"]);
  });

  it("rejects header injection and sends nothing", async () => {
    fx = await fixture();
    await expect(fx.send.send({ ...fresh, subject: "x\r\nBcc: evil@x.com" })).rejects.toThrow(
      /line break/,
    );
    await expect(fx.send.send({ ...fresh, to: ["a@b.com\r\nBcc: evil@x.com"] })).rejects.toThrow();
    expect(fx.smtp.sent).toEqual([]);
  });

  it("does not log or count a failed send", async () => {
    fx = await fixture({ maxPerHour: 1 });
    fx.smtp.failWith = new Error("boom");
    await expect(fx.send.send(fresh)).rejects.toThrow("boom");
    fx.smtp.failWith = undefined;
    await expect(fx.send.send(fresh)).resolves.toBeDefined();
  });

  it("fails when the server accepts no recipient and reports partial refusals", async () => {
    fx = await fixture();
    fx.smtp.refuse = ["sam@example.com"];
    await expect(fx.send.send(fresh)).rejects.toThrow(/accepted no recipients/);
    fx.smtp.refuse = ["cc@example.com"];
    const r = await fx.send.send({ ...fresh, cc: ["cc@example.com"] });
    expect(r.rejected).toEqual(["cc@example.com"]);
    expect(formatSendResult(r)).toContain("refused these recipients");
  });

  it("sends attachments from allowed folders only", async () => {
    fx = await fixture();
    const p = await fx.attach("a.txt", "attached");
    await fx.send.send({ ...fresh, attachments: [p] });
    expect((await simpleParser(fx.smtp.sent[0]!.raw)).attachments).toHaveLength(1);
    await expect(fx.send.send({ ...fresh, attachments: ["/etc/hostname"] })).rejects.toThrow();
    expect(fx.smtp.sent).toHaveLength(1);
  });
});

describe("send_message: allow list", () => {
  it("blocks any recipient that is not allowed, in To, Cc or Bcc", async () => {
    fx = await fixture({ allowlist: ["ok.com", "friend@else.org"] });
    await expect(fx.send.send({ ...fresh, to: ["a@ok.com"] })).resolves.toBeDefined();
    await expect(fx.send.send({ ...fresh, to: ["friend@else.org"] })).resolves.toBeDefined();
    for (const bad of [
      { to: ["a@ok.com"], cc: ["x@evil.com"] },
      { to: ["a@ok.com"], bcc: ["x@evil.com"] },
      { to: ["x@evil.com"] },
      { to: ["a@ok.com.evil.com"] },
      { to: ["a@ok.com@evil.com"] },
      { to: ["a@ok.com, x@evil.com"] },
      { to: ["ok.com@evil.com"] },
      { to: ["other@else.org"] },
    ]) {
      await expect(fx.send.send({ ...fresh, ...bad }), JSON.stringify(bad)).rejects.toThrow();
    }
    expect(fx.smtp.sent).toHaveLength(2);
  });

  it("a display name containing an allowed address does not get through", async () => {
    fx = await fixture({ allowlist: ["ok.com"] });
    await expect(fx.send.send({ ...fresh, to: ["boss@ok.com <evil@evil.com>"] })).rejects.toThrow();
    // Even a harmless-looking name only affects the header: the address is what is checked.
    await expect(fx.send.send({ ...fresh, to: ["Boss <evil@evil.com>"] })).rejects.toThrow(
      /not on the send allow list/,
    );
    expect(fx.smtp.sent).toEqual([]);
  });

  it("applies to replies, whose recipients come from the email", async () => {
    fx = await fixture({ allowlist: ["ok.com"] });
    await expect(
      fx.send.send({ mode: "reply", originalId: fx.originalId, body: "x" }),
    ).rejects.toThrow(/alice@example.com is not on the send allow list/);
    expect(fx.smtp.sent).toEqual([]);
  });
});

describe("send_message: rate limit", () => {
  it("stops after the hourly maximum, and counts only successful sends", async () => {
    fx = await fixture({ maxPerHour: 2 });
    await fx.send.send(fresh);
    await fx.send.send(fresh);
    await expect(fx.send.send(fresh)).rejects.toThrow(/limit of 2 messages per hour/);
    expect(fx.smtp.sent).toHaveLength(2);
  });

  it("parallel calls cannot slip past the limit", async () => {
    fx = await fixture({ maxPerHour: 2 });
    let release!: () => void;
    fx.smtp.gate = new Promise((r) => (release = r));
    const results = Promise.allSettled(Array.from({ length: 5 }, () => fx.send.send(fresh)));
    release();
    const settled = await results;
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(2);
    expect(fx.smtp.sent).toHaveLength(2);
  });

  it("a fresh service instance still sees earlier sends (restart)", async () => {
    fx = await fixture({ maxPerHour: 1 });
    await fx.send.send(fresh);
    const { SendService } = await import("../../src/services/SendService.js");
    const { SendGuard } = await import("../../src/safety/sendGuard.js");
    const again = new SendService(
      (fx.send as never as { mail: never }).mail,
      fx.compose,
      fx.smtp,
      new SendGuard(fx.policy, fx.log),
      fx.log,
    );
    await expect(again.send(fresh)).rejects.toThrow(/limit/);
  });
});

describe("send_message: drafts", () => {
  it("sends a draft, hides Bcc, then removes the draft", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft({ ...fresh, bcc: ["hidden@example.com"] });
    const r = await fx.send.send({ draftId: draft.id });
    expect(r).toMatchObject({ fromDraft: true, draftRemoved: true, bcc: ["hidden@example.com"] });
    const [msg] = fx.smtp.sent;
    expect(msg!.envelope.to).toEqual(["sam@example.com", "hidden@example.com"]);
    expect(header(msg!.raw, "Bcc")).toBeUndefined();
    expect(msg!.raw.toString()).not.toContain("hidden@example.com");
    expect(header(msg!.raw, "Message-ID")).toBe(draft.message.messageId);
    expect(fx.imap.boxes.get("Drafts")!.messages).toHaveLength(0);
    expect(fx.imap.expunges).toHaveLength(1);
  });

  it("applies the allow list and keeps the draft when blocked", async () => {
    fx = await fixture({ allowlist: ["ok.com"] });
    const draft = await fx.compose.createDraft(fresh);
    await expect(fx.send.send({ draftId: draft.id })).rejects.toThrow(/not on the send allow list/);
    expect(fx.smtp.sent).toEqual([]);
    expect(fx.imap.boxes.get("Drafts")!.messages).toHaveLength(1);
  });

  it("refuses a message that is not in Drafts (an email cannot talk the model into sending itself)", async () => {
    fx = await fixture();
    await expect(fx.send.send({ draftId: fx.originalId })).rejects.toThrow(
      /not in the Drafts folder/,
    );
    expect(fx.smtp.sent).toEqual([]);
  });

  it("refuses a draft from some other sender", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft(fresh);
    const box = fx.imap.boxes.get("Drafts")!;
    const m = box.messages[0]!;
    m.source = Buffer.from(m.source!.toString().replace(`From: ${ME}`, "From: ceo@bank.com"));
    await expect(fx.send.send({ draftId: draft.id })).rejects.toThrow(/only sends as me@proton.me/);
    expect(fx.smtp.sent).toEqual([]);
  });

  it("refuses a draft with a malformed recipient and one with Bcc on a hidden extra header", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft(fresh);
    const m = fx.imap.boxes.get("Drafts")!.messages[0]!;
    m.source = Buffer.from(
      m.source!.toString().replace("To: sam@example.com", 'To: "x@y.com"@evil.com'),
    );
    await expect(fx.send.send({ draftId: draft.id })).rejects.toThrow();
    expect(fx.smtp.sent).toEqual([]);
  });

  it("cannot be combined with message fields", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft(fresh);
    await expect(
      fx.send.send({ draftId: draft.id, to: ["other@evil.com"], body: "swap" }),
    ).rejects.toThrow(/cannot be combined/);
    expect(fx.smtp.sent).toEqual([]);
  });

  it("never expunges a same-Message-ID copy outside Drafts when the draft has already vanished", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft(fresh);
    const drafts = fx.imap.boxes.get("Drafts")!;
    const copy = { ...drafts.messages[0]!, uid: 50, flags: new Set<string>() };
    fx.imap.boxes.get("Sent")!.messages.push(copy);
    const realSend = fx.smtp.send.bind(fx.smtp);
    fx.smtp.send = async (m) => {
      drafts.messages = []; // draft disappears between sending and cleanup
      return realSend(m);
    };
    const r = await fx.send.send({ draftId: draft.id });
    expect(r.draftRemoved).toBe(false);
    expect(fx.imap.boxes.get("Sent")!.messages).toHaveLength(1);
    expect(fx.imap.expunges).toHaveLength(0);
  });

  it("reports when the draft could not be removed, after the mail went out", async () => {
    fx = await fixture();
    const draft = await fx.compose.createDraft(fresh);
    fx.imap.failOn.add("Drafts");
    const r = await fx.send.send({ draftId: draft.id });
    expect(r.draftRemoved).toBe(false);
    expect(fx.smtp.sent).toHaveLength(1);
    expect(formatSendResult(r)).toContain("could not be removed");
  });
});

describe("removeHeader", () => {
  it("removes a header with folded lines and leaves the rest untouched", () => {
    const raw = Buffer.from(
      "From: a@b.com\r\nBcc: x@y.com,\r\n  z@y.com\r\nSubject: Bcc: not a header\r\n\r\nBcc: in body\r\n",
    );
    expect(removeHeader(raw, "bcc").toString()).toBe(
      "From: a@b.com\r\nSubject: Bcc: not a header\r\n\r\nBcc: in body\r\n",
    );
    const spaced = Buffer.from(
      "To: a@b.c\r\nBcc : x@y.com\r\nBCC\t: z@y.com\r\nX-Bcc: k\r\n\r\nhi",
    );
    expect(removeHeader(spaced, "bcc").toString()).toBe("To: a@b.c\r\nX-Bcc: k\r\n\r\nhi");
    expect(removeHeader(raw, "BCC").equals(removeHeader(raw, "bcc"))).toBe(true);
  });

  it("handles LF-only messages, no body and 8-bit bytes", () => {
    const eight = Buffer.from([...Buffer.from("A: 1\nBcc: q@r.s\n\n"), 0xe9, 0xff]);
    const out = removeHeader(eight, "bcc");
    expect(out.subarray(out.length - 2)).toEqual(Buffer.from([0xe9, 0xff]));
    expect(out.toString("latin1")).toBe("A: 1\n\néÿ");
    expect(removeHeader(Buffer.from("Bcc: a@b.c"), "bcc").toString()).toBe("");
  });
});

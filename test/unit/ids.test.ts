import { describe, expect, it } from "vitest";
import {
  bareMessageId,
  decodeMessageId,
  encodeMessageId,
  parseMessageIdList,
} from "../../src/util/ids.js";

describe("message ids", () => {
  it("round-trips folder, UIDVALIDITY, UID and Message-ID", () => {
    const ref = {
      path: "Folders/Work/Clients",
      uidValidity: "1700000000",
      uid: 42,
      messageId: "abc@example.com",
    };
    const id = encodeMessageId(ref);
    expect(id).toMatch(/^m1_[A-Za-z0-9_-]+$/);
    expect(decodeMessageId(id)).toEqual(ref);
  });

  it("works without a Message-ID", () => {
    const ref = { path: "INBOX", uidValidity: "1", uid: 7 };
    expect(decodeMessageId(encodeMessageId(ref))).toEqual({ ...ref, messageId: undefined });
  });

  it("rejects ids it did not make, with a helpful message", () => {
    expect(() => decodeMessageId("42")).toThrow(/not a valid message id/);
    expect(() => decodeMessageId("m1_not-json")).toThrow(/not a valid message id/);
    const wrongShape = "m1_" + Buffer.from('["INBOX", 1, "x"]').toString("base64url");
    expect(() => decodeMessageId(wrongShape)).toThrow(/not a valid message id/);
  });

  it("normalises Message-ID headers", () => {
    expect(bareMessageId("<a@b>")).toBe("a@b");
    expect(bareMessageId("  a@b ")).toBe("a@b");
    expect(bareMessageId("")).toBeUndefined();
    expect(parseMessageIdList("<a@b>\r\n <c@d> <e@f>")).toEqual(["a@b", "c@d", "e@f"]);
  });
});

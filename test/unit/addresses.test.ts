import { describe, expect, it } from "vitest";
import {
  Allowlist,
  assertNoControlChars,
  isPlainAddress,
  parseAllowlist,
  parseMailbox,
} from "../../src/safety/addresses.js";

describe("parseMailbox", () => {
  it("accepts plain addresses and named ones", () => {
    expect(parseMailbox("sam@example.com", "To")).toEqual({ address: "sam@example.com" });
    expect(parseMailbox("  Sam Smith <sam@example.com> ", "To")).toEqual({
      name: "Sam Smith",
      address: "sam@example.com",
    });
    expect(parseMailbox('"Doe, Jo" <jo@example.com>', "To")).toEqual({
      name: "Doe, Jo",
      address: "jo@example.com",
    });
    expect(parseMailbox("test@localhost", "To").address).toBe("test@localhost");
  });

  it("rejects CR, LF and other control characters (header injection)", () => {
    for (const bad of [
      "a@b.com\r\nBcc: evil@x.com",
      "a@b.com\nBcc: evil@x.com",
      "Sam\r\n <a@b.com>",
      "a@b.com\u0000",
      "a@b.com ",
    ]) {
      expect(() => parseMailbox(bad, "To"), JSON.stringify(bad)).toThrow(/control character/);
    }
    expect(() => assertNoControlChars("Hello\r\nBcc: x@y.com", "The subject")).toThrow(
      /line break/,
    );
    expect(() => assertNoControlChars("Fine subject", "The subject")).not.toThrow();
  });

  it("rejects more than one mailbox in one entry and other malformed input", () => {
    for (const bad of [
      "a@b.com, c@d.com",
      "a@b.com; c@d.com",
      "a@b.com c@d.com",
      "a@b.com@evil.com",
      '"a@b.com"@evil.com',
      "a@@b.com",
      "@b.com",
      "a@",
      "a@b..com",
      "a@-b.com",
      "a b@c.com",
      "<a@b.com> <c@d.com>",
      "Name <a@b.com> trailing",
      "",
      "plain text",
      "ü@example.com",
    ]) {
      expect(() => parseMailbox(bad, "To"), bad).toThrow(/not a valid email address|display name/);
    }
  });

  it("rejects display names that contain an address or markup", () => {
    expect(() => parseMailbox("ceo@bank.com <evil@x.com>", "To")).toThrow(/display name/);
    expect(() => parseMailbox('"x" <y> <evil@x.com>', "To")).toThrow();
    expect(() => parseMailbox("A<B <evil@x.com>", "To")).toThrow();
  });

  it("isPlainAddress enforces length limits", () => {
    expect(isPlainAddress(`${"a".repeat(65)}@b.com`)).toBe(false);
    expect(isPlainAddress(`a@${"b".repeat(64)}.com`)).toBe(false);
    expect(isPlainAddress("a@b.com")).toBe(true);
  });
});

describe("parseAllowlist", () => {
  it("reads addresses and domains, lowercased, split on commas, semicolons and spaces", () => {
    expect(parseAllowlist("Sam@Example.com, @corp.example; Team.org  other@x.io")).toEqual([
      "sam@example.com",
      "corp.example",
      "team.org",
      "other@x.io",
    ]);
    expect(parseAllowlist(undefined)).toEqual([]);
    expect(parseAllowlist("  ")).toEqual([]);
  });

  it("fails loudly on a bad entry instead of dropping it", () => {
    expect(() => parseAllowlist("good.com, bad entry@@")).toThrow(/not an address or a domain/);
    expect(() => parseAllowlist("*.example.com")).toThrow(/not an address or a domain/);
    expect(() => parseAllowlist("a@b@c.com")).toThrow();
  });
});

describe("Allowlist", () => {
  const list = new Allowlist(parseAllowlist("sam@example.com, allowed.com"));

  it("allows everything when empty", () => {
    expect(new Allowlist([]).allows("anyone@anywhere.net")).toBe(true);
    expect(new Allowlist([]).active).toBe(false);
  });

  it("matches full addresses and domains case-insensitively", () => {
    expect(list.allows("SAM@Example.COM")).toBe(true);
    expect(list.allows("anyone@allowed.com")).toBe(true);
    expect(list.allows("Anyone@ALLOWED.com")).toBe(true);
    expect(list.allows("other@example.com")).toBe(false);
  });

  it("is not fooled by look-alike domains or prefixes", () => {
    for (const a of [
      "a@allowed.com.evil.com",
      "a@evilallowed.com",
      "a@sub.allowed.com",
      "a@allowed.com.",
      "a@allowed.co",
      "allowed.com@evil.com",
      "a@evil.com@allowed.com",
      "a@allowed.com@evil.com",
      "sam@example.com.evil.com",
      "xsam@example.com",
      "a@evil.com,a@allowed.com",
      "a@allowed.com\n",
    ]) {
      expect(list.allows(a), a).toBe(false);
    }
  });

  it("assertAll names every blocked address", () => {
    expect(() => list.assertAll(["a@allowed.com", "x@evil.com", "y@evil.com"])).toThrow(
      /x@evil.com, y@evil.com are not on the send allow list/,
    );
    expect(() => list.assertAll(["a@allowed.com"])).not.toThrow();
  });
});

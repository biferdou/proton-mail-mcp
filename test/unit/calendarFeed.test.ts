import { describe, expect, it } from "vitest";
import {
  createFeed,
  isPrivateHost,
  parseFeedUrl,
  type FeedOptions,
  type FetchLike,
} from "../../src/adapters/calendarFeed.js";
import { UserFacingError } from "../../src/util/errors.js";

const options: FeedOptions = { timeoutMs: 1000, maxBytes: 100, maxRedirects: 3 };
const URL1 = "https://calendar.example.com/share/SECRET-TOKEN.ics";

const res = (body: string, init: ResponseInit = {}) => new Response(body, init);
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

describe("parseFeedUrl", () => {
  it("accepts https and turns webcal into https", () => {
    expect(parseFeedUrl(URL1).href).toBe(URL1);
    expect(parseFeedUrl("webcal://calendar.example.com/a.ics").href).toBe(
      "https://calendar.example.com/a.ics",
    );
  });

  it.each([
    "http://example.com/a.ics",
    "file:///etc/passwd",
    "ftp://example.com/a.ics",
    "not a url",
  ])("rejects %s", (bad) => {
    expect(() => parseFeedUrl(bad)).toThrow(UserFacingError);
  });

  it("rejects credentials in the link and never repeats the path in the error", () => {
    expect(() => parseFeedUrl("https://user:pw@example.com/a.ics")).toThrow(
      /user name or password/,
    );
    try {
      parseFeedUrl("http://example.com/SECRET-TOKEN");
    } catch (err) {
      expect((err as Error).message).not.toContain("SECRET-TOKEN");
    }
  });
});

describe("isPrivateHost", () => {
  it.each([
    "localhost",
    "127.0.0.1",
    "10.0.0.5",
    "192.168.1.1",
    "172.16.0.1",
    "169.254.169.254",
    "[::1]",
    "printer.local",
    "fd00::1",
    "[::ffff:7f00:1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:a00:1]",
    "[::7f00:1]",
    "[64:ff9b::7f00:1]",
    "[fe80::1]",
    "localhost.",
    "x.internal.",
  ])("%s is private", (h) => expect(isPrivateHost(h)).toBe(true));
  it.each(["calendar.proton.me", "8.8.8.8", "172.32.0.1", "[2606:4700::1111]", "[::ffff:808:808]"])(
    "%s is public",
    (h) => expect(isPrivateHost(h)).toBe(false),
  );
});

describe("createFeed", () => {
  it("sends a plain GET with no credentials and no redirect following", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f: FetchLike = async (url, init) => {
      seen = { url, init };
      return res("BEGIN:VCALENDAR");
    };
    expect(await createFeed(URL1, f, options).fetchText()).toBe("BEGIN:VCALENDAR");
    expect(seen?.url).toBe(URL1);
    expect(seen?.init.redirect).toBe("manual");
    expect(seen?.init.credentials).toBe("omit");
    expect(seen?.init.method).toBe("GET");
    expect(Object.keys(seen?.init.headers as Record<string, string>)).toEqual(["Accept"]);
    expect(seen?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("labels the feed with the host only", () => {
    expect(createFeed(URL1, async () => res(""), options).label).toBe("calendar.example.com");
  });

  it("follows https redirects", async () => {
    const urls: string[] = [];
    const f: FetchLike = async (url) => {
      urls.push(url);
      return urls.length === 1 ? redirect("https://cdn.example.net/x.ics") : res("ok");
    };
    expect(await createFeed(URL1, f, options).fetchText()).toBe("ok");
    expect(urls).toEqual([URL1, "https://cdn.example.net/x.ics"]);
  });

  it.each([
    ["http://cdn.example.net/x.ics", /non-https/],
    ["https://127.0.0.1/x.ics", /private/],
    ["https://localhost:8443/x.ics", /private/],
    ["file:///etc/passwd", /non-https/],
  ])("refuses a redirect to %s", async (target, message) => {
    const f: FetchLike = async () => redirect(target);
    await expect(createFeed(URL1, f, options).fetchText()).rejects.toThrow(message);
  });

  it("gives up after too many redirects", async () => {
    const f: FetchLike = async () => redirect("https://a.example.net/");
    await expect(createFeed(URL1, f, options).fetchText()).rejects.toThrow(/too many redirects/);
  });

  it("fails on HTTP errors", async () => {
    const f: FetchLike = async () => res("no", { status: 404 });
    await expect(createFeed(URL1, f, options).fetchText()).rejects.toThrow("HTTP 404");
  });

  it("refuses a body over the cap, declared or streamed", async () => {
    const big = "x".repeat(101);
    const declared: FetchLike = async () => res(big, { headers: { "content-length": "101" } });
    await expect(createFeed(URL1, declared, options).fetchText()).rejects.toThrow(/too large/);
    const streamed: FetchLike = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("x".repeat(60)));
            c.enqueue(new TextEncoder().encode("x".repeat(60)));
            c.close();
          },
        }),
      );
    await expect(createFeed(URL1, streamed, options).fetchText()).rejects.toThrow(/too large/);
  });
});

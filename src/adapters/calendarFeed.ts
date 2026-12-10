import { UserFacingError } from "../util/errors.js";

/**
 * Fetches calendar share links (ICS feeds) from the user's configuration.
 *
 * This is the only code in the project that talks to a host other than Bridge on this
 * computer, so it is deliberately narrow:
 *  - https only; the URLs come from configuration, never from tool input or from email;
 *  - no credentials or cookies are sent, only an Accept header;
 *  - redirects are followed by hand, a few at most, and only to https URLs on public hosts;
 *  - a timeout and a size cap;
 *  - the URL is never logged or put in an error, because a share link is a secret.
 */

export interface CalendarFeed {
  /** Where the link points, for messages: the host only, never the secret path. */
  label: string;
  fetchText(): Promise<string>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface FeedOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
}

export const DEFAULT_FEED_OPTIONS: FeedOptions = {
  timeoutMs: 10_000,
  maxBytes: 5 * 1024 * 1024,
  maxRedirects: 3,
};

/** Validates one configured link. Accepts webcal:// as the https link it stands for. */
export function parseFeedUrl(raw: string): URL {
  const trimmed = raw.trim().replace(/^webcals?:\/\//i, "https://");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UserFacingError(
      "PROTON_MCP_CALENDAR_URLS contains something that is not a web address.",
      "Use full https:// links, separated by commas.",
    );
  }
  if (url.protocol !== "https:") {
    throw new UserFacingError(
      `PROTON_MCP_CALENDAR_URLS contains a link that does not use https (${url.protocol.replace(":", "")}://${url.hostname}).`,
      "Only https:// calendar links are used. Create the share link again or change the scheme to https.",
    );
  }
  if (url.username || url.password) {
    throw new UserFacingError(
      `PROTON_MCP_CALENDAR_URLS contains a link for ${url.hostname} with a user name or password in it.`,
      "Credentials are never sent. Use a share link that works without signing in.",
    );
  }
  return url;
}

function isPrivateV4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Expands an IPv6 literal to eight 16-bit groups, or undefined if it is not valid. */
function ipv6Groups(h: string): number[] | undefined {
  let s = h.replace(/%.*$/, "");
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((n) => n > 255)) return undefined;
    const hi = (((o[0] ?? 0) << 8) | (o[1] ?? 0)).toString(16);
    const lo = (((o[2] ?? 0) << 8) | (o[3] ?? 0)).toString(16);
    s = `${s.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const parts = s.split("::");
  if (parts.length > 2) return undefined;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts[1] ? parts[1].split(":") : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (parts.length === 1 && head.length !== 8)) return undefined;
  const all = [...head, ...Array<string>(fill).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? all
    : undefined;
}

/** True for hosts that are on this machine or a private network, which a redirect must not reach. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (h.includes(":")) {
    const g = ipv6Groups(h);
    if (!g) return true; // unparsable: refuse
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
    if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80) return true; // ULA, link-local
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
      // ::, ::1, IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d)
      if (g5 === 0 && g6 === 0 && g7 <= 1) return true;
      if (g5 === 0 || g5 === 0xffff) return isPrivateV4(g6 >> 8, g6 & 0xff);
    }
    // NAT64 64:ff9b::/96 embeds an IPv4 address
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateV4(g6 >> 8, g6 & 0xff);
    }
    return false;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  return m ? isPrivateV4(Number(m[1]), Number(m[2])) : false;
}

export function createFeed(
  rawUrl: string,
  fetchImpl: FetchLike = fetch,
  options: FeedOptions = DEFAULT_FEED_OPTIONS,
): CalendarFeed {
  const start = parseFeedUrl(rawUrl);
  const label = start.hostname;
  return {
    label,
    async fetchText() {
      let url = start;
      for (let hop = 0; hop <= options.maxRedirects; hop++) {
        const res = await fetchImpl(url.href, {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          headers: { Accept: "text/calendar, text/plain;q=0.5" },
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          await res.body?.cancel().catch(() => undefined);
          if (!location) throw new Error("redirect without a location");
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            throw new Error("redirect to an invalid address");
          }
          if (next.protocol !== "https:") throw new Error("redirect to a non-https address");
          if (isPrivateHost(next.hostname)) throw new Error("redirect to a private address");
          url = next;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${res.status}`);
        }
        return readCapped(res, options.maxBytes);
      }
      throw new Error("too many redirects");
    },
  };
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error("response too large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

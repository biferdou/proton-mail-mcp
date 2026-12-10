import { UserFacingError } from "../util/errors.js";

export interface Mailbox {
  name?: string;
  address: string;
}

/** Any control character, including CR, LF and NUL, plus the Unicode line breaks. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** Rejects CR, LF and other control characters, which would let input add mail headers. */
export function assertNoControlChars(value: string, field: string): void {
  if (CONTROL.test(value)) {
    throw new UserFacingError(
      `${field} contains a line break or control character, which is not allowed.`,
      "Remove the line breaks and send it again.",
    );
  }
}

/** True for a plain ASCII address: one @, a dotted local part, and a domain of ordinary labels. */
export function isPlainAddress(value: string): boolean {
  if (value.length > 254) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local)) return false;
  return domain.length > 0 && domain.split(".").every((l) => l.length <= 63 && LABEL.test(l));
}

/**
 * Display names come from email too, so keep them harmless. A name that contains an
 * address would make "alice@bank.com <evil@x.com>" look trustworthy in the recipient's client.
 */
export function cleanDisplayName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  let n = name.trim();
  if (n.length >= 2 && n.startsWith('"') && n.endsWith('"')) n = n.slice(1, -1).trim();
  if (!n || CONTROL.test(n) || /[<>@"\\]/.test(n) || n.length > 100) return undefined;
  return n;
}

/**
 * Parses one recipient typed as "a@b.com" or "Name <a@b.com>". Strict on purpose: exactly
 * one mailbox, an ASCII address, a clean display name. Throws a UserFacingError otherwise.
 */
export function parseMailbox(input: string, field: string): Mailbox {
  assertNoControlChars(input, field);
  const text = input.trim();
  const angle = /^(.*)<([^<>]*)>$/.exec(text);
  const rawAddress = angle ? (angle[2] ?? "") : text;
  const address = rawAddress.trim();
  if (!isPlainAddress(address)) {
    throw new UserFacingError(
      `${field}: "${text.slice(0, 80)}" is not a valid email address.`,
      'Give one plain address per entry, such as "sam@example.com" or "Sam <sam@example.com>".',
    );
  }
  let name: string | undefined;
  if (angle) {
    const given = (angle[1] ?? "").trim();
    name = cleanDisplayName(given);
    if (given && name === undefined) {
      throw new UserFacingError(
        `${field}: the display name in "${text.slice(0, 80)}" is not allowed.`,
        "Display names cannot contain @, angle brackets, quotes or backslashes. Use the plain address instead.",
      );
    }
  }
  return name ? { name, address } : { address };
}

export function parseMailboxes(inputs: string[] | undefined, field: string): Mailbox[] {
  return (inputs ?? []).map((i) => parseMailbox(i, field));
}

/** The form addresses are compared in. */
export const addressKey = (address: string) => address.toLowerCase();

/** Removes repeats, keeping the first of each address. */
export function dedupe(list: Mailbox[], seen = new Set<string>()): Mailbox[] {
  return list.filter((m) => {
    const k = addressKey(m.address);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Reads PROTON_MCP_SEND_ALLOWLIST: addresses ("sam@example.com") and domains
 * ("example.com" or "@example.com"), separated by commas, semicolons or whitespace.
 * An entry that is neither is an error, because dropping it silently could widen the list.
 */
export function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  const entries = raw
    .split(/[,;\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  for (const e of entries) {
    const domain = e.startsWith("@") ? e.slice(1) : e;
    const valid = e.includes("@") && !e.startsWith("@") ? isPlainAddress(e) : isDomain(domain);
    if (!valid) {
      throw new UserFacingError(
        `PROTON_MCP_SEND_ALLOWLIST has an entry that is not an address or a domain: "${e.slice(0, 80)}".`,
        "Use full addresses (sam@example.com) and/or domains (example.com), separated by commas.",
      );
    }
  }
  return [...new Set(entries.map((e) => (e.startsWith("@") ? e.slice(1) : e)))];
}

function isDomain(value: string): boolean {
  return value.length <= 253 && value.split(".").every((l) => l.length <= 63 && LABEL.test(l));
}

/**
 * Checks recipients against the allow list. Matching is on the parsed address, lowercased:
 * a full-address entry must equal it, a domain entry must equal the part after the @
 * (so "example.com" does not admit "example.com.evil.net" or "evilexample.com").
 */
export class Allowlist {
  constructor(private readonly entries: string[]) {}

  get active(): boolean {
    return this.entries.length > 0;
  }

  allows(address: string): boolean {
    if (!this.active) return true;
    const key = addressKey(address);
    if (!isPlainAddress(key)) return false;
    const domain = key.slice(key.indexOf("@") + 1);
    return this.entries.includes(key) || this.entries.includes(domain);
  }

  /** Throws unless every address is allowed. */
  assertAll(addresses: string[]): void {
    const blocked = addresses.filter((a) => !this.allows(a));
    if (blocked.length === 0) return;
    throw new UserFacingError(
      `Not sent: ${blocked.join(", ")} ${blocked.length === 1 ? "is" : "are"} not on the send allow list.`,
      "Only addresses and domains in PROTON_MCP_SEND_ALLOWLIST (the allow list setting of the extension) can receive mail from Claude. Add them there if you want to allow this.",
    );
  }
}

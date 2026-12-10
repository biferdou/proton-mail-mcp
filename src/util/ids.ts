import { UserFacingError } from "./errors.js";

/**
 * Where a message lives, plus its Message-ID header.
 *
 * IMAP UIDs are only valid inside one folder and change when a message moves.
 * The Message-ID header lets us find the message again if that happens.
 */
export interface MessageRef {
  path: string;
  uidValidity: string;
  uid: number;
  messageId?: string;
}

const PREFIX = "m1_";

/** Encodes a message reference as one opaque, URL-safe string that Claude can pass back. */
export function encodeMessageId(ref: MessageRef): string {
  const parts: (string | number)[] = [ref.path, ref.uidValidity, ref.uid];
  if (ref.messageId) parts.push(ref.messageId);
  return PREFIX + Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

export function decodeMessageId(id: string): MessageRef {
  const invalid = () =>
    new UserFacingError(
      `"${id.slice(0, 80)}" is not a valid message id.`,
      "Use an id exactly as search_messages or get_thread returned it.",
    );
  const trimmed = id.trim();
  if (!trimmed.startsWith(PREFIX)) throw invalid();
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(trimmed.slice(PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  if (
    !Array.isArray(parts) ||
    parts.length < 3 ||
    typeof parts[0] !== "string" ||
    typeof parts[1] !== "string" ||
    typeof parts[2] !== "number" ||
    (parts[3] !== undefined && typeof parts[3] !== "string")
  ) {
    throw invalid();
  }
  return { path: parts[0], uidValidity: parts[1], uid: parts[2], messageId: parts[3] };
}

/** Normalises a Message-ID to the bare form inside angle brackets. */
export function bareMessageId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /<([^<>\s]+)>/.exec(value);
  const bare = (m?.[1] ?? value).trim();
  return bare || undefined;
}

/** All Message-IDs in a References or In-Reply-To header, in order. */
export function parseMessageIdList(value: string | undefined): string[] {
  if (!value) return [];
  return [...value.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1] as string);
}

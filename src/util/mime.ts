/**
 * Removes every header called name from a raw message, leaving the rest byte for byte.
 * Used to take the Bcc line out of a draft before it is sent, so Bcc recipients stay hidden.
 */
export function removeHeader(raw: Buffer, name: string): Buffer {
  // latin1 maps bytes to characters one to one, so nothing is altered by the round trip.
  const text = raw.toString("latin1");
  const match = /\r?\n\r?\n/.exec(text);
  // The header block includes the line break that ends its last header.
  const headEnd = match ? match.index + (match[0].startsWith("\r\n") ? 2 : 1) : text.length;
  const head = text.slice(0, headEnd);
  const rest = text.slice(headEnd);
  const lines = head.split(/(?<=\n)/);
  const kept: string[] = [];
  let skipping = false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(`^${escaped}[ \\t]*:`, "i");
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (!skipping) kept.push(line);
      continue;
    }
    skipping = matcher.test(line);
    if (!skipping) kept.push(line);
  }
  return Buffer.from(kept.join("") + rest, "latin1");
}

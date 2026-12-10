import { convert } from "html-to-text";

const MAX_URL = 100;

/** Long tracking links waste Claude's context. Keep the site, drop the rest. */
export function shortenUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"')\]]+/g, (url) => {
    if (url.length <= MAX_URL) return url;
    try {
      const u = new URL(url);
      return `${u.protocol}//${u.host}/… (long link shortened)`;
    } catch {
      return url.slice(0, MAX_URL) + "…";
    }
  });
}

/** Proton, Gmail, Apple Mail and Outlook all mark the quoted part of a reply differently. */
const QUOTE_SELECTORS = [
  "blockquote.protonmail_quote",
  "div.protonmail_quote",
  ".gmail_quote",
  "blockquote[type=cite]",
  "#appendonsend",
  "#divRplyFwdMsg",
  ".moz-cite-prefix",
];

export function htmlToText(html: string, keepQuoted = false): string {
  const skip = { format: "skip" };
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", ...skip },
      { selector: "style", ...skip },
      { selector: "script", ...skip },
      { selector: "head", ...skip },
      {
        selector: "a",
        options: { hideLinkHrefIfSameAsText: true, linkBrackets: ["<", ">"] },
      },
      { selector: "h1", options: { uppercase: false } },
      { selector: "h2", options: { uppercase: false } },
      { selector: "h3", options: { uppercase: false } },
      { selector: "table", format: "dataTable", options: { uppercaseHeaderCells: false } },
      ...(keepQuoted ? [] : QUOTE_SELECTORS.map((selector) => ({ selector, ...skip }))),
    ],
  });
}

/** Lines that start the quoted original in a plain-text reply. */
const REPLY_HEADER = [
  /^On .{0,200}(wrote|écrit|schrieb|escribió|scritto):?\s*$/i,
  /^Le .{0,200}a écrit\s*:?\s*$/i,
  /^Am .{0,200}schrieb .{0,100}:?\s*$/i,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i,
  /^_{10,}\s*$/, // Outlook's divider before "From: ... Sent: ..."
];

/** Proton adds this line to mail sent from its apps. */
const PROTON_FOOTER =
  /^\s*Sent with (\[)?Proton Mail(\]\(.*\))?( secure email)?\.?\s*(<[^>]*>)?\s*$/i;

/**
 * Removes the quoted earlier messages and signature from a reply, so a thread
 * doesn't repeat itself. Forwarded messages are kept: they are the content.
 */
export function trimQuotedText(text: string): string {
  const lines = text.split("\n");
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (/^-{2,}\s*Forwarded message/i.test(line)) break;
    // A two-line "On Mon, ... \n ... wrote:" header.
    const twoLines = `${line} ${(lines[i + 1] ?? "").trim()}`;
    const isFromBlock = /^From: /.test(line) && /^(Sent|Date): /i.test((lines[i + 1] ?? "").trim());
    const matches = REPLY_HEADER.some((re) => re.test(line)) || isFromBlock;
    if (matches || (/^On /i.test(line) && REPLY_HEADER[0]!.test(twoLines))) {
      cut = i;
      break;
    }
    // A block of "> quoted" lines that runs to the end of the message.
    if (
      line.startsWith(">") &&
      lines.slice(i).every((l) => l.trim() === "" || l.trim().startsWith(">"))
    ) {
      cut = i;
      break;
    }
  }
  let kept = lines.slice(0, cut);
  // Signature: "-- " on its own line (RFC 3676; HTML mail often loses the space),
  // when it is in the last part of the message.
  const sig = kept.findIndex((l, idx) => /^-- ?$/.test(l) && idx >= kept.length - 15);
  if (sig !== -1) kept = kept.slice(0, sig);
  kept = kept.filter((l) => !PROTON_FOOTER.test(l));
  return kept.join("\n");
}

export function tidy(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/\u200b|\u200c|\u200d|\ufeff|\u034f/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface BodyInput {
  text?: string;
  html?: string | false;
}

/** Turns a parsed message body into compact plain text for Claude. */
export function cleanBody(body: BodyInput, options: { keepQuoted?: boolean } = {}): string {
  const keepQuoted = options.keepQuoted ?? false;
  let text: string;
  if (body.html) {
    text = htmlToText(body.html, keepQuoted);
  } else {
    text = body.text ?? "";
  }
  if (!keepQuoted) text = trimQuotedText(text);
  return tidy(shortenUrls(text));
}

export interface Slice {
  text: string;
  /** Where the next slice starts, if the text was cut. */
  nextOffset?: number;
  total: number;
}

/** Cuts text to at most max characters, preferring to stop at a line or word break. */
export function sliceText(text: string, offset: number, max: number): Slice {
  const total = text.length;
  if (offset >= total) return { text: "", total };
  if (total - offset <= max) return { text: text.slice(offset), total };
  let end = offset + max;
  const window = text.slice(offset, end);
  const breakAt = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
  if (breakAt > max * 0.8) end = offset + breakAt;
  return { text: text.slice(offset, end), nextOffset: end, total };
}

/** A short one-line preview for search results. */
export function snippet(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1).trimEnd() + "…";
}

import type { ImapAdapter, MailboxSession, RawStructure } from "../adapters/imap.js";
import type { CalendarFeed } from "../adapters/calendarFeed.js";
import { logger } from "../util/logger.js";
import type { FolderService } from "./FolderService.js";
import {
  dayInZone,
  dayToMs,
  parseIcs,
  resolveEvents,
  type CalendarEvent,
  type Versioned,
  type Window,
} from "./ics.js";

export interface EventRange {
  /** Inclusive start. */
  from: Date;
  /** Exclusive end. */
  to: Date;
  /** IANA zone used to decide which days the range covers and to read floating times. */
  timeZone: string;
  limit: number;
}

export interface EventList {
  events: CalendarEvent[];
  /** Events inside the range before the limit was applied. */
  total: number;
  scan: {
    /** Messages whose structure was looked at. */
    messages: number;
    /** Messages that carried a calendar part. */
    invites: number;
    /** More mail matched than is scanned, so older invites may be missing. */
    mailTruncated: boolean;
    feedsRead: number;
    feedsFailed: { label: string; reason: string }[];
  };
}

const DAY_MS = 86_400_000;
/** Messages are searched from this long before the range, since invites go out ahead of time. */
const LOOKBACK_DAYS = 180;
const MAX_MESSAGES = 600;
const BATCH = 100;
const MAX_PART_BYTES = 512 * 1024;
const MAX_CACHED_PARTS = 300;
/** A calendar part with one of these methods is a reply to an invite, not an event. */
const NOT_EVENTS = new Set(["REPLY", "COUNTER", "DECLINECOUNTER", "REFRESH"]);

interface Candidate {
  uid: number;
  part: string;
  subject: string;
  receivedMs: number;
}

export class CalendarService {
  /** Calendar text by message part. Messages do not change, so it never goes stale. */
  private readonly parts = new Map<string, string>();

  constructor(
    private readonly imap: ImapAdapter,
    private readonly folders: FolderService,
    private readonly feeds: CalendarFeed[] = [],
    private readonly now: () => number = Date.now,
  ) {}

  async list(range: EventRange): Promise<EventList> {
    const tz = range.timeZone;
    const window: Window = {
      fromMs: range.from.getTime(),
      toMs: range.to.getTime(),
      fromDayMs: dayToMs(dayInZone(range.from.getTime(), tz)),
      toDayMs: dayToMs(dayInZone(range.to.getTime() - 1, tz)) + DAY_MS,
    };

    const versions: Versioned[] = [];
    const scan = {
      messages: 0,
      invites: 0,
      mailTruncated: false,
      feedsRead: 0,
      feedsFailed: [] as { label: string; reason: string }[],
    };

    await this.readMail(range, tz, versions, scan);
    await this.readFeeds(tz, versions, scan);

    const all = resolveEvents(versions, window, tz);
    return { events: all.slice(0, range.limit), total: all.length, scan };
  }

  private async readMail(
    range: EventRange,
    tz: string,
    versions: Versioned[],
    scan: EventList["scan"],
  ): Promise<void> {
    const path = (await this.folders.pathForRole("\\All")) ?? "INBOX";
    const since = new Date(range.from.getTime() - LOOKBACK_DAYS * DAY_MS);
    await this.imap.withMailbox(path, async (box) => {
      const uids = (await box.search({ since })).sort((a, b) => b - a);
      scan.mailTruncated = uids.length > MAX_MESSAGES;
      const candidates: Candidate[] = [];
      for (let i = 0; i < Math.min(uids.length, MAX_MESSAGES); i += BATCH) {
        const batch = uids.slice(i, Math.min(i + BATCH, MAX_MESSAGES));
        // The structure says which messages carry a calendar part without downloading any body.
        for (const s of await box.fetchSummaries(batch)) {
          scan.messages += 1;
          for (const part of calendarParts(s.structure)) {
            const when = s.envelope?.date ?? s.internalDate;
            candidates.push({
              uid: s.uid,
              part,
              subject: (s.envelope?.subject ?? "").replace(/\s+/g, " ").trim(),
              receivedMs: when ? new Date(when).getTime() : 0,
            });
          }
        }
      }
      for (const c of candidates) {
        const text = await this.partText(box, c);
        if (!text) continue;
        const cal = parseIcs(text, tz);
        if (cal.events.length === 0 || (cal.method && NOT_EVENTS.has(cal.method))) continue;
        scan.invites += 1;
        const source = c.subject ? `invite: ${truncate(c.subject, 60)}` : "invite";
        for (const def of cal.events) {
          versions.push({ def, source, receivedMs: c.receivedMs });
        }
      }
    });
  }

  private async partText(box: MailboxSession, c: Candidate): Promise<string | undefined> {
    const key = `${box.path}|${box.uidValidity}|${c.uid}|${c.part}`;
    const hit = this.parts.get(key);
    if (hit !== undefined) return hit;
    let buf: Buffer | undefined;
    try {
      buf = await box.fetchPart(c.uid, c.part, MAX_PART_BYTES);
    } catch (err) {
      logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        "Calendar part not read",
      );
      return undefined;
    }
    if (!buf) return undefined;
    const text = buf.toString("utf8");
    if (this.parts.size >= MAX_CACHED_PARTS) {
      const oldest = this.parts.keys().next().value;
      if (oldest !== undefined) this.parts.delete(oldest);
    }
    this.parts.set(key, text);
    return text;
  }

  private async readFeeds(
    tz: string,
    versions: Versioned[],
    scan: EventList["scan"],
  ): Promise<void> {
    const results = await Promise.all(
      this.feeds.map(async (feed, i) => {
        try {
          return { feed, i, text: await feed.fetchText() };
        } catch (err) {
          // A failing link must not fail the tool. Say which host, never the URL.
          const reason = err instanceof Error ? err.message : String(err);
          logger.warn({ host: feed.label, reason }, "Calendar link could not be read");
          scan.feedsFailed.push({ label: feed.label, reason: shortReason(err) });
          return undefined;
        }
      }),
    );
    const receivedMs = this.now();
    for (const r of results) {
      if (!r) continue;
      const cal = parseIcs(r.text, tz);
      scan.feedsRead += 1;
      const source = `calendar link ${r.i + 1} (${r.feed.label})`;
      for (const def of cal.events) versions.push({ def, source, receivedMs });
    }
  }
}

/** Part numbers of the calendar parts of a message: text/calendar, application/ics or *.ics files. */
export function calendarParts(root: RawStructure | undefined): string[] {
  const out: string[] = [];
  const walk = (node: RawStructure, fallbackPart: string) => {
    if (node.childNodes?.length) {
      node.childNodes.forEach((child, i) =>
        walk(child, node.part ? `${node.part}.${i + 1}` : String(i + 1)),
      );
      return;
    }
    const type = node.type.toLowerCase();
    const name = (
      node.dispositionParameters?.filename ??
      node.parameters?.name ??
      ""
    ).toLowerCase();
    const isCalendar =
      type === "text/calendar" ||
      type === "application/ics" ||
      ((type === "application/octet-stream" || type === "text/plain") && name.endsWith(".ics")) ||
      name.endsWith(".ics");
    if (!isCalendar) return;
    if (node.size !== undefined && node.size > MAX_PART_BYTES * 2) return;
    out.push(node.part ?? fallbackPart);
  };
  if (root) walk(root, "1");
  return out;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A reason fit to show: no URLs, no paths. */
function shortReason(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  if (/abort|timeout/i.test(m)) return "timed out";
  if (/too large/i.test(m)) return "response too large";
  if (/^HTTP \d+$/.test(m)) return m;
  if (/redirect/i.test(m)) return m;
  return "could not be fetched";
}

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapUntrusted } from "../format/untrusted.js";
import type { CalendarService, EventList } from "../services/CalendarService.js";
import {
  dayInZone,
  dayToMs,
  formatInZone,
  isValidZone,
  msToDay,
  wallToInstant,
  type CalendarEvent,
} from "../services/ics.js";
import { UserFacingError } from "../util/errors.js";
import { toolErrorResult } from "./result.js";

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 366;

const INPUT =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Reads "2026-12-14" or "2026-12-14T09:00[:00][Z|+01:00]". Date-only has no time of day. */
function parseInstant(value: string, tz: string, name: string): { ms: number; dateOnly: boolean } {
  const m = INPUT.exec(value.trim());
  if (!m) {
    throw new UserFacingError(
      `${name} "${value}" is not a date.`,
      "Use YYYY-MM-DD or YYYY-MM-DDTHH:MM, for example 2026-12-14 or 2026-12-14T09:00.",
    );
  }
  const day = dayToMs(m[1] as string);
  if (m[2] === undefined) {
    return { ms: wallToInstant(wall(day, 0, 0, 0), tz), dateOnly: true };
  }
  const h = Number(m[2]);
  const min = Number(m[3]);
  const sec = Number(m[4] ?? 0);
  const offset = m[5];
  if (offset) {
    const sign = offset.startsWith("-") ? -1 : 1;
    const digits = offset.replace(/[^0-9]/g, "");
    const mins = offset === "Z" ? 0 : Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4));
    return { ms: day + ((h * 60 + min) * 60 + sec) * 1000 - sign * mins * 60_000, dateOnly: false };
  }
  return { ms: wallToInstant(wall(day, h, min, sec), tz), dateOnly: false };
}

function wall(dayMs: number, hour: number, minute: number, second: number) {
  const d = new Date(dayMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour,
    minute,
    second,
  };
}

export interface RangeInput {
  from?: string;
  to?: string;
  timezone?: string;
}

/**
 * Works out the range to read. Defaults to today and the next 6 days. A date-only `to` includes
 * that whole day. Days are the user's days in the given zone (UTC when none is given).
 */
export function resolveRange(
  input: RangeInput,
  now: number,
): { from: Date; to: Date; timeZone: string } {
  const timeZone = input.timezone?.trim() || "UTC";
  if (!isValidZone(timeZone)) {
    throw new UserFacingError(
      `"${timeZone}" is not a time zone name.`,
      "Use an IANA name such as Europe/Paris, America/New_York or UTC.",
    );
  }
  const from = input.from
    ? parseInstant(input.from, timeZone, "from").ms
    : wallToInstant(wall(dayToMs(dayInZone(now, timeZone)), 0, 0, 0), timeZone);
  let to: number;
  if (input.to) {
    const t = parseInstant(input.to, timeZone, "to");
    to = t.dateOnly
      ? wallToInstant(wall(dayToMs(dayInZone(t.ms, timeZone)) + DAY_MS, 0, 0, 0), timeZone)
      : t.ms;
  } else {
    const startDay = dayToMs(dayInZone(from, timeZone));
    to = wallToInstant(wall(startDay + 7 * DAY_MS, 0, 0, 0), timeZone);
  }
  if (to <= from) {
    throw new UserFacingError("The end of the range is not after its start.", "Check from and to.");
  }
  if (to - from > MAX_RANGE_DAYS * DAY_MS) {
    throw new UserFacingError(
      `The range is longer than ${MAX_RANGE_DAYS} days.`,
      "Ask for a shorter range, for example one month at a time.",
    );
  }
  return { from: new Date(from), to: new Date(to), timeZone };
}

/** "2026-12-15 14:00-15:00", "2026-12-15 22:00 to 2026-12-16 01:00", "2026-12-15 (all day)". */
export function formatWhen(e: CalendarEvent, tz: string): string {
  if (e.allDay) {
    const first = msToDay(e.startMs);
    const last = msToDay(e.endMs - DAY_MS);
    return last > first ? `${first} to ${last} (all day)` : `${first} (all day)`;
  }
  const start = formatInZone(e.startMs, tz);
  if (e.endMs === e.startMs) return start;
  const end = formatInZone(e.endMs, tz);
  return start.slice(0, 10) === end.slice(0, 10)
    ? `${start}-${end.slice(11)}`
    : `${start} to ${end}`;
}

/** One event per line. All of it comes from email or calendar files, so the caller wraps it. */
export function formatEventLine(e: CalendarEvent, tz: string): string {
  const parts = [
    formatWhen(e, tz),
    e.title,
    e.location ? `at ${e.location}` : "",
    e.organizer ? `organizer ${e.organizer}` : "",
    e.recurring ? "recurring" : "",
    e.tentative ? "tentative" : "",
    e.zoneUnknown ? `time zone not recognised, read as ${tz}` : "",
    `source: ${e.source}`,
  ];
  return `- ${parts.filter(Boolean).join(" | ")}`;
}

export function formatEvents(
  list: EventList,
  range: { from: Date; to: Date; timeZone: string },
): string {
  const tz = range.timeZone;
  const first = dayInZone(range.from.getTime(), tz);
  const last = dayInZone(range.to.getTime() - 1, tz);
  const span = first === last ? first : `${first} to ${last}`;
  const lines: string[] = [];
  const { scan } = list;

  if (list.events.length === 0) {
    lines.push(`No events found for ${span} (times in ${tz}).`);
  } else {
    const count =
      list.total > list.events.length
        ? `${list.events.length} of ${list.total} events (raise limit or shorten the range to see the rest)`
        : `${list.total} ${list.total === 1 ? "event" : "events"}`;
    lines.push(`${count} for ${span}, earliest first. Times are in ${tz}.`);
    lines.push(wrapUntrusted(list.events.map((e) => formatEventLine(e, tz)).join("\n")));
  }

  lines.push(
    "Experimental: this is not your Proton calendar. It only knows events from invites in your mail " +
      `(${scan.invites} calendar ${scan.invites === 1 ? "message" : "messages"} among ${scan.messages} recent messages scanned)` +
      (scan.feedsRead
        ? ` and ${scan.feedsRead} configured calendar ${scan.feedsRead === 1 ? "link" : "links"}`
        : "") +
      ". Invites show up whether or not you accepted them.",
  );
  if (scan.mailTruncated) {
    lines.push("Only the newest messages were scanned, so older invites may be missing.");
  }
  for (const f of scan.feedsFailed) {
    lines.push(
      `The calendar link for ${f.label} could not be read (${f.reason}). Its events are missing.`,
    );
  }
  return lines.join("\n");
}

export function registerCalendarTools(
  server: McpServer,
  calendar: CalendarService,
  options: { hasLinks: boolean },
  now: () => number = Date.now,
): void {
  server.registerTool(
    "list_calendar_events",
    {
      title: "List calendar events (experimental)",
      description:
        "EXPERIMENTAL. List events in a date range, earliest first. Proton Bridge does not expose the Proton Calendar, " +
        "so events come only from calendar invites (.ics attachments and text/calendar parts) found in recent mail" +
        (options.hasLinks ? " and from the calendar share links the user configured" : "") +
        ". Updates and cancellations are applied by event id and sequence number, and recurring events are expanded inside the range. " +
        "Invites are listed whether or not the user accepted them, and events created directly in Proton Calendar are not included unless shared by link. " +
        "Defaults to today and the next 6 days. Read-only.",
      inputSchema: {
        from: z
          .string()
          .optional()
          .describe(
            "Start of the range: YYYY-MM-DD or YYYY-MM-DDTHH:MM. Defaults to the start of today.",
          ),
        to: z
          .string()
          .optional()
          .describe(
            "End of the range. A plain YYYY-MM-DD includes that whole day. Defaults to 7 days after from. At most 366 days after from.",
          ),
        timezone: z
          .string()
          .optional()
          .describe(
            "IANA time zone for the days and for the times shown, for example Europe/Paris. Defaults to UTC, so pass the user's zone when it is known.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("Most events to return. Default 50."),
      },
      annotations: { readOnlyHint: true, openWorldHint: options.hasLinks },
    },
    async ({ from, to, timezone, limit }) => {
      try {
        const range = resolveRange({ from, to, timezone }, now());
        const list = await calendar.list({ ...range, limit });
        return { content: [{ type: "text", text: formatEvents(list, range) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

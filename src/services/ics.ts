import ICAL from "ical.js";

/**
 * Parsing and expanding iCalendar (.ics) data. Pure functions, no network and no IMAP.
 *
 * Everything is reduced to plain numbers: timed events are instants (ms since the epoch),
 * all-day events are the UTC midnight of their calendar date (so they never shift with a
 * time zone). Only DST-aware conversions go through Intl.
 */

const DAY_MS = 86_400_000;
/** A hard limit on occurrences walked for one recurring event. */
const MAX_OCCURRENCES = 4000;
const MAX_EVENTS_PER_FILE = 1000;

/** Windows time zone names that appear in invites from Outlook, mapped to IANA names. */
const WINDOWS_ZONES: Record<string, string> = {
  utc: "UTC",
  "gmt standard time": "Europe/London",
  "greenwich standard time": "Atlantic/Reykjavik",
  "w. europe standard time": "Europe/Berlin",
  "romance standard time": "Europe/Paris",
  "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw",
  "e. europe standard time": "Europe/Chisinau",
  "gtb standard time": "Europe/Bucharest",
  "fle standard time": "Europe/Kiev",
  "russian standard time": "Europe/Moscow",
  "turkey standard time": "Europe/Istanbul",
  "eastern standard time": "America/New_York",
  "central standard time": "America/Chicago",
  "mountain standard time": "America/Denver",
  "pacific standard time": "America/Los_Angeles",
  "us mountain standard time": "America/Phoenix",
  "alaskan standard time": "America/Anchorage",
  "atlantic standard time": "America/Halifax",
  "sa pacific standard time": "America/Bogota",
  "e. south america standard time": "America/Sao_Paulo",
  "india standard time": "Asia/Kolkata",
  "china standard time": "Asia/Shanghai",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "singapore standard time": "Asia/Singapore",
  "arabian standard time": "Asia/Dubai",
  "aus eastern standard time": "Australia/Sydney",
  "new zealand standard time": "Pacific/Auckland",
  "south africa standard time": "Africa/Johannesburg",
  "egypt standard time": "Africa/Cairo",
  "morocco standard time": "Africa/Casablanca",
};

// ---------------------------------------------------------------- time zones

const formatterCache = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(tz: string): Intl.DateTimeFormat | undefined {
  let f = formatterCache.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      f = null;
    }
    formatterCache.set(tz, f);
  }
  return f ?? undefined;
}

/** The IANA name for a TZID from an invite, or undefined if it is not one we know. */
export function resolveZone(tzid: string | undefined): string | undefined {
  if (!tzid) return undefined;
  const cleaned = tzid.trim().replace(/^\/+/, "");
  if (formatterFor(cleaned)) return cleaned;
  const mapped = WINDOWS_ZONES[cleaned.toLowerCase()];
  if (mapped && formatterFor(mapped)) return mapped;
  // Some producers prefix IANA names, e.g. "/freeassociation.sourceforge.net/Europe/Paris".
  const tail = cleaned.split("/").slice(-2).join("/");
  if (tail !== cleaned && formatterFor(tail)) return tail;
  return undefined;
}

export interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock fields an instant has in a zone. */
export function wallInZone(ms: number, tz: string): Wall {
  const f = formatterFor(tz);
  if (!f) throw new Error(`Unknown time zone ${tz}`);
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return {
    year: p.year ?? 1970,
    month: p.month ?? 1,
    day: p.day ?? 1,
    hour: (p.hour ?? 0) % 24,
    minute: p.minute ?? 0,
    second: p.second ?? 0,
  };
}

const wallAsUtc = (w: Wall) => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);

/** The instant at which a zone's clock shows this wall time (the earlier one if it happens twice). */
export function wallToInstant(w: Wall, tz: string): number {
  if (tz === "UTC") return wallAsUtc(w);
  const guess = wallAsUtc(w);
  const offsetAt = (ms: number) => wallAsUtc(wallInZone(ms, tz)) - Math.floor(ms / 1000) * 1000;
  // The zone's offset a day before and a day after: at most one DST change lies between them.
  const before = offsetAt(guess - DAY_MS);
  const after = offsetAt(guess + DAY_MS);
  const valid = [before, after]
    .map((off) => guess - off)
    .filter((ms) => wallAsUtc(wallInZone(ms, tz)) === guess);
  if (valid.length > 0) return Math.min(...valid);
  // The clock skips this time (spring forward): read it with the offset from before the change.
  return guess - before;
}

/** "YYYY-MM-DD" of an instant in a zone. */
export function dayInZone(ms: number, tz: string): string {
  const w = wallInZone(ms, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** "YYYY-MM-DD HH:mm" of an instant in a zone. */
export function formatInZone(ms: number, tz: string): string {
  const w = wallInZone(ms, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`;
}

export function isValidZone(tz: string): boolean {
  return formatterFor(tz) !== undefined;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** UTC midnight of a "YYYY-MM-DD" date. */
export function dayToMs(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`Bad date ${day}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function msToDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// ---------------------------------------------------------------- parsing

/** One VEVENT as found in a file: a single version of one event or one occurrence of it. */
export interface EventDef {
  uid: string;
  /** Identifies one occurrence of a recurring event (RECURRENCE-ID). Absent for the event itself. */
  recurrenceKey?: number;
  sequence: number;
  /** DTSTAMP in ms, 0 if missing. */
  stamp: number;
  cancelled: boolean;
  title: string;
  location?: string;
  organizer?: string;
  tentative: boolean;
  allDay: boolean;
  /** TZID of DTSTART as a valid IANA name. Undefined for UTC and for floating times. */
  zone?: string;
  /** True when DTSTART names a zone we could not resolve, so the time is read as local. */
  zoneUnknown: boolean;
  /** True for UTC times and for ones in a resolved zone, false for floating ones. */
  anchored: boolean;
  recurring: boolean;
  /** The VEVENT, kept for expanding recurrences. */
  component: ICAL.Component;
  /** The VTIMEZONEs of the file this event came from, re-registered when expanding it. */
  zones: ICAL.Timezone[];
}

export interface ParsedCalendar {
  /** The calendar-level METHOD (REQUEST, CANCEL, PUBLISH, REPLY ...), upper case. */
  method?: string;
  events: EventDef[];
}

function text(c: ICAL.Component, name: string): string | undefined {
  const v = c.getFirstPropertyValue(name);
  if (v === null || v === undefined) return undefined;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s || undefined;
}

function organizerOf(c: ICAL.Component): string | undefined {
  const prop = c.getFirstProperty("organizer");
  if (!prop) return undefined;
  const cn = prop.getParameter("cn");
  const value = String(prop.getFirstValue() ?? "").replace(/^mailto:/i, "");
  const name = typeof cn === "string" ? cn.trim() : "";
  if (name && value) return `${name} <${value}>`;
  return name || value || undefined;
}

interface ResolvedTime {
  /** Instant (timed) or UTC midnight of the date (all-day). */
  ms: number;
  allDay: boolean;
  zone?: string;
  zoneUnknown: boolean;
  anchored: boolean;
}

/**
 * Turns an iCalendar time into a number. `floatingZone` is the zone used to read floating
 * times and times in zones we do not know.
 */
function resolveTime(
  time: ICAL.Time,
  tzid: string | undefined,
  floatingZone: string,
  registered: Set<string>,
): ResolvedTime {
  if (time.isDate) {
    return {
      ms: Date.UTC(time.year, time.month - 1, time.day),
      allDay: true,
      zoneUnknown: false,
      anchored: true,
    };
  }
  const wall: Wall = {
    year: time.year,
    month: time.month,
    day: time.day,
    hour: time.hour,
    minute: time.minute,
    second: time.second,
  };
  if (time.zone === ICAL.Timezone.utcTimezone) {
    return { ms: wallAsUtc(wall), allDay: false, zoneUnknown: false, anchored: true };
  }
  if (tzid) {
    // The file's own VTIMEZONE first, then IANA and Windows names.
    if (registered.has(tzid) && time.zone && time.zone.tzid === tzid) {
      return {
        ms: time.toUnixTime() * 1000,
        allDay: false,
        zone: resolveZone(tzid),
        zoneUnknown: false,
        anchored: true,
      };
    }
    const zone = resolveZone(tzid);
    if (zone) {
      return {
        ms: wallToInstant(wall, zone),
        allDay: false,
        zone,
        zoneUnknown: false,
        anchored: true,
      };
    }
    return {
      ms: wallToInstant(wall, floatingZone),
      allDay: false,
      zoneUnknown: true,
      anchored: false,
    };
  }
  return {
    ms: wallToInstant(wall, floatingZone),
    allDay: false,
    zoneUnknown: false,
    anchored: false,
  };
}

function tzidOf(c: ICAL.Component, prop: string): string | undefined {
  const p = c.getFirstProperty(prop);
  const v = p?.getParameter("tzid");
  return typeof v === "string" ? v : undefined;
}

function timeOf(c: ICAL.Component, prop: string): ICAL.Time | undefined {
  const v = c.getFirstPropertyValue(prop);
  return v instanceof ICAL.Time ? v : undefined;
}

/**
 * Parses an .ics file into event definitions. Never throws on bad input: unreadable files and
 * events without a UID or start time are skipped.
 */
export function parseIcs(source: string, floatingZone = "UTC"): ParsedCalendar {
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(source));
  } catch {
    return { events: [] };
  }
  if (root.name !== "vcalendar") return { events: [] };

  // Make the file's own VTIMEZONEs known so ical.js resolves them while expanding rules.
  ICAL.TimezoneService.reset();
  const registered = new Set<string>();
  const zones: ICAL.Timezone[] = [];
  for (const vtz of root.getAllSubcomponents("vtimezone")) {
    try {
      const tz = new ICAL.Timezone(vtz);
      if (tz.tzid) {
        ICAL.TimezoneService.register(tz, tz.tzid);
        registered.add(tz.tzid);
        zones.push(tz);
      }
    } catch {
      // A broken VTIMEZONE: fall back to IANA names.
    }
  }

  const methodRaw = text(root, "method");
  const method = methodRaw?.toUpperCase();
  const events: EventDef[] = [];
  for (const vevent of root.getAllSubcomponents("vevent").slice(0, MAX_EVENTS_PER_FILE)) {
    try {
      const uid = text(vevent, "uid");
      const start = timeOf(vevent, "dtstart");
      if (!uid || !start) continue;
      const startTz = tzidOf(vevent, "dtstart");
      const s = resolveTime(start, startTz, floatingZone, registered);

      let recurrenceKey: number | undefined;
      const rid = timeOf(vevent, "recurrence-id");
      if (rid) {
        recurrenceKey = resolveTime(
          rid,
          tzidOf(vevent, "recurrence-id"),
          floatingZone,
          registered,
        ).ms;
      }
      const status = text(vevent, "status")?.toUpperCase();
      const dtstamp = timeOf(vevent, "dtstamp");
      const seq = Number(text(vevent, "sequence"));
      events.push({
        uid,
        recurrenceKey,
        sequence: Number.isFinite(seq) ? seq : 0,
        stamp: dtstamp ? dtstamp.toUnixTime() * 1000 : 0,
        cancelled: status === "CANCELLED" || method === "CANCEL",
        title: text(vevent, "summary") ?? "(no title)",
        location: text(vevent, "location"),
        organizer: organizerOf(vevent),
        tentative: status === "TENTATIVE",
        allDay: s.allDay,
        zone: s.zone,
        zoneUnknown: s.zoneUnknown,
        anchored: s.anchored,
        recurring: vevent.hasProperty("rrule") || vevent.hasProperty("rdate"),
        component: vevent,
        zones,
      });
    } catch {
      // One malformed event does not spoil the rest of the file.
    }
  }
  return { method, events };
}

// ---------------------------------------------------------------- expanding

export interface Occurrence {
  startMs: number;
  endMs: number;
}

export interface Window {
  /** Timed events must end after this instant ... */
  fromMs: number;
  /** ... and start before this one. */
  toMs: number;
  /** All-day events: UTC midnight of the first and the day after the last day in range. */
  fromDayMs: number;
  toDayMs: number;
}

const inWindow = (o: Occurrence, allDay: boolean, w: Window): boolean => {
  if (allDay) return o.endMs > w.fromDayMs && o.startMs < w.toDayMs;
  return (
    o.startMs < w.toMs && (o.endMs > w.fromMs || (o.endMs === o.startMs && o.startMs >= w.fromMs))
  );
};

/** The length of one occurrence, from DTEND or DURATION. */
function durationOf(def: EventDef, startMs: number, floatingZone: string): number {
  const c = def.component;
  const end = timeOf(c, "dtend");
  if (end) {
    const endTzid = tzidOf(c, "dtend");
    const endZones = new Set<string>();
    if (endTzid && ICAL.TimezoneService.has(endTzid)) endZones.add(endTzid);
    const e = resolveTime(end, endTzid, floatingZone, endZones);
    // An end in another zone is still an instant; only all-day/timed mismatches need care.
    if (e.allDay === def.allDay) return Math.max(0, e.ms - startMs);
  }
  const dur = c.getFirstPropertyValue("duration");
  if (dur instanceof ICAL.Duration) {
    const ms = dur.toSeconds() * 1000;
    return def.allDay ? Math.max(DAY_MS, Math.ceil(ms / DAY_MS) * DAY_MS) : Math.max(0, ms);
  }
  return def.allDay ? DAY_MS : 0;
}

/**
 * The occurrences of one definition that fall inside the window. A recurring event is walked
 * with ical.js (RRULE, RDATE and EXDATE), stopping as soon as it passes the window.
 */
export function occurrencesIn(def: EventDef, window: Window, floatingZone: string): Occurrence[] {
  const c = def.component;
  // The registry is process-wide: make it hold this event's own file zones, not the last file's.
  ICAL.TimezoneService.reset();
  for (const tz of def.zones) ICAL.TimezoneService.register(tz, tz.tzid);
  const start = timeOf(c, "dtstart");
  if (!start) return [];
  const tzid = tzidOf(c, "dtstart");
  const registered = new Set<string>();
  if (tzid && ICAL.TimezoneService.has(tzid)) registered.add(tzid);
  const first = resolveTime(start, tzid, floatingZone, registered);
  const duration = durationOf(def, first.ms, floatingZone);
  const limit = def.allDay ? window.toDayMs : window.toMs;

  const out: Occurrence[] = [];
  const consider = (startMs: number) => {
    const o = { startMs, endMs: startMs + duration };
    if (inWindow(o, def.allDay, window)) out.push(o);
  };

  if (!def.recurring || def.recurrenceKey !== undefined) {
    consider(first.ms);
    return out;
  }
  let it: ICAL.RecurExpansion;
  try {
    it = new ICAL.RecurExpansion({ component: c, dtstart: start });
  } catch {
    consider(first.ms);
    return out;
  }
  for (let i = 0; i < MAX_OCCURRENCES; i++) {
    const next = it.next();
    if (!next) break;
    const at = resolveTime(next, tzid, floatingZone, registered).ms;
    if (at >= limit) break;
    consider(at);
  }
  return out;
}

// ---------------------------------------------------------------- merging

/** A definition together with where it came from, for choosing between versions. */
export interface Versioned {
  def: EventDef;
  /** Label shown to the user, for example the invite's subject. */
  source: string;
  /** When this version was received (ms). Breaks ties between equal SEQUENCE and DTSTAMP. */
  receivedMs: number;
}

export interface CalendarEvent {
  uid: string;
  title: string;
  location?: string;
  organizer?: string;
  tentative: boolean;
  allDay: boolean;
  startMs: number;
  endMs: number;
  /** The zone the event was written in, when known. */
  zone?: string;
  zoneUnknown: boolean;
  recurring: boolean;
  source: string;
}

const newer = (a: Versioned, b: Versioned): boolean =>
  a.def.sequence !== b.def.sequence
    ? a.def.sequence > b.def.sequence
    : a.def.stamp !== b.def.stamp
      ? a.def.stamp > b.def.stamp
      : a.receivedMs > b.receivedMs;

/**
 * Applies updates and cancellations and expands recurrences into the events inside the window.
 * For each event (and each changed occurrence of it) the version with the highest SEQUENCE wins;
 * ties go to the later DTSTAMP, then to the later message.
 */
export function resolveEvents(
  versions: Versioned[],
  window: Window,
  floatingZone: string,
): CalendarEvent[] {
  const best = new Map<string, Versioned>();
  for (const v of versions) {
    const key = `${v.def.uid}\u0000${v.def.recurrenceKey ?? ""}`;
    const cur = best.get(key);
    if (!cur || newer(v, cur)) best.set(key, v);
  }

  const byUid = new Map<string, { master?: Versioned; exceptions: Versioned[] }>();
  for (const v of best.values()) {
    const entry = byUid.get(v.def.uid) ?? { exceptions: [] };
    if (v.def.recurrenceKey === undefined) entry.master = v;
    else entry.exceptions.push(v);
    byUid.set(v.def.uid, entry);
  }

  const events: CalendarEvent[] = [];
  const emit = (v: Versioned, o: Occurrence) => {
    const d = v.def;
    events.push({
      uid: d.uid,
      title: d.title,
      location: d.location,
      organizer: d.organizer,
      tentative: d.tentative,
      allDay: d.allDay,
      startMs: o.startMs,
      endMs: o.endMs,
      zone: d.zone,
      zoneUnknown: d.zoneUnknown,
      recurring: d.recurring || d.recurrenceKey !== undefined,
      source: v.source,
    });
  };

  for (const { master, exceptions } of byUid.values()) {
    // A cancelled series takes all its occurrences with it.
    if (master && master.def.cancelled) continue;
    const replaced = new Set(exceptions.map((e) => e.def.recurrenceKey));
    if (master) {
      for (const o of occurrencesIn(master.def, window, floatingZone)) {
        if (!replaced.has(o.startMs)) emit(master, o);
      }
    }
    for (const e of exceptions) {
      if (e.def.cancelled) continue;
      for (const o of occurrencesIn(e.def, window, floatingZone)) emit(e, o);
    }
  }
  return events.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      Number(b.allDay) - Number(a.allDay) ||
      a.title.localeCompare(b.title),
  );
}

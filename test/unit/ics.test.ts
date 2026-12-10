import { describe, expect, it } from "vitest";
import {
  dayInZone,
  formatInZone,
  parseIcs,
  resolveEvents,
  resolveZone,
  wallToInstant,
  type Versioned,
  type Window,
} from "../../src/services/ics.js";

const DAY = 86_400_000;
const ms = (iso: string) => Date.parse(iso);
const iso = (n: number) => new Date(n).toISOString().replace(".000Z", "Z");

function window(from: string, to: string): Window {
  const f = ms(from);
  const t = ms(to);
  return {
    fromMs: f,
    toMs: t,
    fromDayMs: Date.UTC(
      new Date(f).getUTCFullYear(),
      new Date(f).getUTCMonth(),
      new Date(f).getUTCDate(),
    ),
    toDayMs:
      Date.UTC(
        new Date(t - 1).getUTCFullYear(),
        new Date(t - 1).getUTCMonth(),
        new Date(t - 1).getUTCDate(),
      ) + DAY,
  };
}

const PARIS = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Paris",
  "BEGIN:STANDARD",
  "DTSTART:19701025T030000",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "END:STANDARD",
  "BEGIN:DAYLIGHT",
  "DTSTART:19700329T020000",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "END:DAYLIGHT",
  "END:VTIMEZONE",
];

function calendar(events: string[][], opts: { method?: string; tz?: string[] } = {}): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    ...(opts.method ? [`METHOD:${opts.method}`] : []),
    ...(opts.tz ?? []),
    ...events.flatMap((e) => ["BEGIN:VEVENT", ...e, "END:VEVENT"]),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

function versions(text: string, source = "test", receivedMs = 0): Versioned[] {
  return parseIcs(text, "UTC").events.map((def) => ({ def, source, receivedMs }));
}

const resolve = (vs: Versioned[], from: string, to: string, tz = "UTC") =>
  resolveEvents(vs, window(from, to), tz);

describe("time zones", () => {
  it("reads a zone defined by the file's own VTIMEZONE, in winter and in summer", () => {
    const text = calendar(
      [
        [
          "UID:w@x",
          "SUMMARY:Winter",
          "DTSTART;TZID=Europe/Paris:20261215T150000",
          "DTEND;TZID=Europe/Paris:20261215T160000",
        ],
        [
          "UID:s@x",
          "SUMMARY:Summer",
          "DTSTART;TZID=Europe/Paris:20270701T150000",
          "DTEND;TZID=Europe/Paris:20270701T160000",
        ],
      ],
      { tz: PARIS },
    );
    const events = resolve(versions(text), "2026-12-01T00:00:00Z", "2027-08-01T00:00:00Z");
    expect(events.map((e) => [e.title, iso(e.startMs), iso(e.endMs)])).toEqual([
      ["Winter", "2026-12-15T14:00:00Z", "2026-12-15T15:00:00Z"],
      ["Summer", "2027-07-01T13:00:00Z", "2027-07-01T14:00:00Z"],
    ]);
    expect(events[0]?.zone).toBe("Europe/Paris");
  });

  it("reads an IANA TZID without a VTIMEZONE", () => {
    const text = calendar([
      ["UID:a@x", "SUMMARY:NY", "DTSTART;TZID=America/New_York:20261215T090000", "DURATION:PT30M"],
    ]);
    const [e] = resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(iso(e!.startMs)).toBe("2026-12-15T14:00:00Z");
    expect(iso(e!.endMs)).toBe("2026-12-15T14:30:00Z");
  });

  it("maps Windows time zone names", () => {
    expect(resolveZone("Romance Standard Time")).toBe("Europe/Paris");
    const text = calendar([
      [
        "UID:a@x",
        "SUMMARY:Outlook",
        "DTSTART;TZID=Romance Standard Time:20261215T150000",
        "DTEND;TZID=Romance Standard Time:20261215T160000",
      ],
    ]);
    const [e] = resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(iso(e!.startMs)).toBe("2026-12-15T14:00:00Z");
  });

  it("reads UTC times as they are", () => {
    const text = calendar([
      ["UID:a@x", "SUMMARY:U", "DTSTART:20261215T140000Z", "DTEND:20261215T150000Z"],
    ]);
    const [e] = resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(iso(e!.startMs)).toBe("2026-12-15T14:00:00Z");
    expect(e!.zoneUnknown).toBe(false);
  });

  it("reads floating times in the requested zone", () => {
    const text = calendar([
      ["UID:a@x", "SUMMARY:F", "DTSTART:20261215T090000", "DTEND:20261215T100000"],
    ]);
    const parsed = parseIcs(text, "Asia/Tokyo").events.map((def) => ({
      def,
      source: "t",
      receivedMs: 0,
    }));
    const [e] = resolveEvents(
      parsed,
      window("2026-12-14T00:00:00Z", "2026-12-16T00:00:00Z"),
      "Asia/Tokyo",
    );
    expect(iso(e!.startMs)).toBe("2026-12-15T00:00:00Z");
  });

  it("flags an unknown zone and reads it as local time", () => {
    const text = calendar([
      ["UID:a@x", "SUMMARY:?", "DTSTART;TZID=Mars/Olympus:20261215T090000", "DURATION:PT1H"],
    ]);
    const [e] = resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(e!.zoneUnknown).toBe(true);
    expect(iso(e!.startMs)).toBe("2026-12-15T09:00:00Z");
  });

  it("converts around a DST change", () => {
    // 2026-03-29 02:30 does not exist in Paris; 2026-10-25 02:30 happens twice (first one wins).
    expect(
      iso(
        wallToInstant(
          { year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 },
          "Europe/Paris",
        ),
      ),
    ).toBe("2026-10-25T00:30:00Z");
    expect(formatInZone(ms("2026-12-15T14:00:00Z"), "Europe/Paris")).toBe("2026-12-15 15:00");
    expect(dayInZone(ms("2026-12-15T23:30:00Z"), "Asia/Tokyo")).toBe("2026-12-16");
  });
});

describe("all-day events", () => {
  const text = calendar([
    ["UID:h@x", "SUMMARY:Holiday", "DTSTART;VALUE=DATE:20261224", "DTEND;VALUE=DATE:20261227"],
    ["UID:b@x", "SUMMARY:Birthday", "DTSTART;VALUE=DATE:20261230"],
  ]);

  it("covers whole days, and DTEND is exclusive", () => {
    const events = resolve(versions(text), "2026-12-26T00:00:00Z", "2026-12-27T00:00:00Z");
    expect(events.map((e) => e.title)).toEqual(["Holiday"]);
    expect(resolve(versions(text), "2026-12-27T00:00:00Z", "2026-12-28T00:00:00Z")).toEqual([]);
  });

  it("defaults to one day when there is no end", () => {
    const [e] = resolve(versions(text), "2026-12-30T00:00:00Z", "2026-12-31T00:00:00Z");
    expect(e!.allDay).toBe(true);
    expect(e!.endMs - e!.startMs).toBe(DAY);
  });
});

describe("recurrence", () => {
  const weekly = (extra: string[] = [], tzid = "Europe/Paris") => [
    "UID:weekly@x",
    "SUMMARY:Standup",
    `DTSTART;TZID=${tzid}:20261019T090000`,
    `DTEND;TZID=${tzid}:20261019T093000`,
    "RRULE:FREQ=WEEKLY;BYDAY=MO",
    ...extra,
  ];

  it.each([
    ["with a VTIMEZONE", { tz: PARIS }],
    ["with an IANA name only", {}],
  ])("keeps 09:00 local across the October DST change %s", (_name, opts) => {
    const events = resolve(
      versions(calendar([weekly()], opts)),
      "2026-10-19T00:00:00Z",
      "2026-11-10T00:00:00Z",
    );
    expect(events.map((e) => iso(e.startMs))).toEqual([
      "2026-10-19T07:00:00Z",
      "2026-10-26T08:00:00Z",
      "2026-11-02T08:00:00Z",
      "2026-11-09T08:00:00Z",
    ]);
    expect(events.every((e) => e.recurring)).toBe(true);
  });

  it("expands only inside the window, even for a series that began long ago", () => {
    const text = calendar([
      [
        "UID:old@x",
        "SUMMARY:Daily",
        "DTSTART:20200101T100000Z",
        "DURATION:PT15M",
        "RRULE:FREQ=DAILY",
      ],
    ]);
    const events = resolve(versions(text), "2026-12-10T00:00:00Z", "2026-12-13T00:00:00Z");
    expect(events.map((e) => iso(e.startMs))).toEqual([
      "2026-12-10T10:00:00Z",
      "2026-12-11T10:00:00Z",
      "2026-12-12T10:00:00Z",
    ]);
  });

  it("honours EXDATE, COUNT and UNTIL", () => {
    const base = ["UID:r@x", "SUMMARY:R", "DTSTART:20261201T100000Z", "DTEND:20261201T110000Z"];
    const exdate = resolve(
      versions(calendar([[...base, "RRULE:FREQ=DAILY;COUNT=5", "EXDATE:20261203T100000Z"]])),
      "2026-12-01T00:00:00Z",
      "2026-12-31T00:00:00Z",
    );
    expect(exdate.map((e) => iso(e.startMs).slice(8, 10))).toEqual(["01", "02", "04", "05"]);
    const until = resolve(
      versions(calendar([[...base, "RRULE:FREQ=DAILY;UNTIL=20261203T235959Z"]])),
      "2026-12-01T00:00:00Z",
      "2026-12-31T00:00:00Z",
    );
    expect(until).toHaveLength(3);
  });

  it("repeats all-day events", () => {
    const text = calendar([
      ["UID:ad@x", "SUMMARY:Bins", "DTSTART;VALUE=DATE:20261201", "RRULE:FREQ=WEEKLY;COUNT=3"],
    ]);
    const events = resolve(versions(text), "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z");
    expect(events.map((e) => iso(e.startMs).slice(0, 10))).toEqual([
      "2026-12-01",
      "2026-12-08",
      "2026-12-15",
    ]);
  });

  it("applies a moved occurrence and drops a cancelled one", () => {
    const text = calendar([
      [
        "UID:s@x",
        "SUMMARY:Series",
        "DTSTART:20261201T100000Z",
        "DTEND:20261201T110000Z",
        "RRULE:FREQ=DAILY;COUNT=4",
      ],
      [
        "UID:s@x",
        "SUMMARY:Series (moved)",
        "RECURRENCE-ID:20261202T100000Z",
        "DTSTART:20261202T150000Z",
        "DTEND:20261202T160000Z",
        "SEQUENCE:1",
      ],
      [
        "UID:s@x",
        "SUMMARY:Series",
        "RECURRENCE-ID:20261203T100000Z",
        "DTSTART:20261203T100000Z",
        "DTEND:20261203T110000Z",
        "STATUS:CANCELLED",
        "SEQUENCE:1",
      ],
    ]);
    const events = resolve(versions(text), "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z");
    expect(events.map((e) => [e.title, iso(e.startMs)])).toEqual([
      ["Series", "2026-12-01T10:00:00Z"],
      ["Series (moved)", "2026-12-02T15:00:00Z"],
      ["Series", "2026-12-04T10:00:00Z"],
    ]);
  });

  it("does not run away on an unbounded rule", () => {
    const text = calendar([
      ["UID:e@x", "SUMMARY:E", "DTSTART:20000101T100000Z", "RRULE:FREQ=SECONDLY"],
    ]);
    const t0 = Date.now();
    resolve(versions(text), "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("updates and cancellations", () => {
  const event = (seq: number, summary: string, start: string, extra: string[] = []) => [
    "UID:meet@x",
    `SEQUENCE:${seq}`,
    `SUMMARY:${summary}`,
    `DTSTART:${start}`,
    "DURATION:PT1H",
    ...extra,
  ];

  it("keeps the highest SEQUENCE whatever the order of arrival", () => {
    const v1 = versions(
      calendar([event(0, "Original", "20261215T100000Z")], { method: "REQUEST" }),
      "mail 1",
      200,
    );
    const v2 = versions(
      calendar([event(1, "Moved", "20261216T100000Z")], { method: "REQUEST" }),
      "mail 2",
      100,
    );
    for (const vs of [
      [...v1, ...v2],
      [...v2, ...v1],
    ]) {
      const events = resolve(vs, "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z");
      expect(events.map((e) => [e.title, e.source])).toEqual([["Moved", "mail 2"]]);
    }
  });

  it("removes an event that a later CANCEL names", () => {
    const req = versions(calendar([event(0, "Meet", "20261215T100000Z")], { method: "REQUEST" }));
    const cancel = versions(calendar([event(1, "Meet", "20261215T100000Z")], { method: "CANCEL" }));
    expect(resolve([...req, ...cancel], "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z")).toEqual(
      [],
    );
  });

  it("removes an event with STATUS:CANCELLED", () => {
    const req = versions(calendar([event(0, "Meet", "20261215T100000Z")]));
    const cancelled = versions(
      calendar([event(2, "Meet", "20261215T100000Z", ["STATUS:CANCELLED"])]),
    );
    expect(resolve([...req, ...cancelled], "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z")).toEqual(
      [],
    );
  });

  it("brings an event back when a higher SEQUENCE re-adds it after a cancel", () => {
    const vs = [
      ...versions(calendar([event(1, "Meet", "20261215T100000Z")], { method: "CANCEL" })),
      ...versions(calendar([event(2, "Meet again", "20261215T100000Z")], { method: "REQUEST" })),
    ];
    expect(resolve(vs, "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z").map((e) => e.title)).toEqual(
      ["Meet again"],
    );
  });

  it("breaks a SEQUENCE tie with DTSTAMP, then with the later message", () => {
    const a = versions(
      calendar([event(0, "A", "20261215T100000Z", ["DTSTAMP:20261201T000000Z"])]),
      "a",
      999,
    );
    const b = versions(
      calendar([event(0, "B", "20261215T100000Z", ["DTSTAMP:20261202T000000Z"])]),
      "b",
      1,
    );
    expect(resolve([...a, ...b], "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z")[0]?.title).toBe(
      "B",
    );
    const c = versions(calendar([event(0, "C", "20261215T100000Z")]), "c", 5);
    const d = versions(calendar([event(0, "D", "20261215T100000Z")]), "d", 9);
    expect(resolve([...c, ...d], "2026-12-14T00:00:00Z", "2026-12-20T00:00:00Z")[0]?.title).toBe(
      "D",
    );
  });

  it("cancels the whole series when the master is cancelled", () => {
    const series = versions(
      calendar([
        ["UID:s@x", "SEQUENCE:0", "SUMMARY:S", "DTSTART:20261201T100000Z", "RRULE:FREQ=DAILY"],
      ]),
    );
    const cancel = versions(
      calendar([["UID:s@x", "SEQUENCE:1", "SUMMARY:S", "DTSTART:20261201T100000Z"]], {
        method: "CANCEL",
      }),
    );
    expect(resolve([...series, ...cancel], "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z")).toEqual(
      [],
    );
  });
});

describe("robustness", () => {
  it("returns nothing for garbage and skips events that cannot be read", () => {
    expect(parseIcs("not a calendar").events).toEqual([]);
    expect(
      parseIcs("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR").events,
    ).toEqual([]);
    const text = calendar([
      ["SUMMARY:No uid", "DTSTART:20261215T100000Z"],
      ["UID:ok@x", "SUMMARY:Fine", "DTSTART:20261215T100000Z"],
    ]);
    expect(parseIcs(text).events.map((e) => e.title)).toEqual(["Fine"]);
  });

  it("reads folded lines, escaped text, organizer and location", () => {
    const text = calendar([
      [
        "UID:f@x",
        "SUMMARY:Planning\\, Q1 with a very long title that is folded over ",
        " two lines",
        "LOCATION:Room 4\\; Floor 2",
        "ORGANIZER;CN=Alice Example:mailto:alice@example.com",
        "DTSTART:20261215T100000Z",
        "STATUS:TENTATIVE",
      ],
    ]);
    const [e] = resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(e?.title).toBe("Planning, Q1 with a very long title that is folded over two lines");
    expect(e?.location).toBe("Room 4; Floor 2");
    expect(e?.organizer).toBe("Alice Example <alice@example.com>");
    expect(e?.tentative).toBe(true);
  });

  it("includes events that straddle the window edges", () => {
    const text = calendar([
      ["UID:n@x", "SUMMARY:Night", "DTSTART:20261214T220000Z", "DTEND:20261215T020000Z"],
    ]);
    expect(resolve(versions(text), "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z")).toHaveLength(1);
    expect(resolve(versions(text), "2026-12-15T02:00:00Z", "2026-12-16T00:00:00Z")).toHaveLength(0);
  });
});

describe("VTIMEZONE scoping across files", () => {
  const custom = (name: string) =>
    PARIS.map((l) => (l === "TZID:Europe/Paris" ? `TZID:${name}` : l));
  const weekly = (name: string, uid: string) =>
    calendar(
      [
        [
          `UID:${uid}`,
          `DTSTART;TZID=${name}:20261201T090000`,
          `DTEND;TZID=${name}:20261201T100000`,
          "RRULE:FREQ=WEEKLY;COUNT=2",
          "SUMMARY:x",
        ],
      ],
      { tz: custom(name) },
    );

  it("keeps each file's own zone rules when several files are parsed before expanding", () => {
    const a = versions(weekly("Custom Zone A", "a"));
    const b = versions(weekly("Custom Zone B", "b"));
    const events = resolve([...a, ...b], "2026-12-01T00:00:00Z", "2026-12-20T00:00:00Z");
    expect(events.filter((e) => e.uid === "a").map((e) => iso(e.startMs))).toEqual([
      "2026-12-01T08:00:00Z",
      "2026-12-08T08:00:00Z",
    ]);
    expect(events.filter((e) => e.uid === "b").map((e) => iso(e.startMs))).toEqual([
      "2026-12-01T08:00:00Z",
      "2026-12-08T08:00:00Z",
    ]);
    expect(events.every((e) => !e.zoneUnknown)).toBe(true);
  });
});

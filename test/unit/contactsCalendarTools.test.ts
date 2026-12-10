import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createServer } from "../../src/server.js";
import { UserFacingError } from "../../src/util/errors.js";
import { FakeImap } from "./fakeImap.js";
import { FakeSmtp } from "./fakeSmtp.js";

const base = { PROTON_BRIDGE_USERNAME: "me@proton.me", PROTON_BRIDGE_PASSWORD: "pw" };

describe("calendar link configuration", () => {
  it("is empty by default", () => {
    expect(loadConfig(base).calendarUrls).toEqual([]);
    expect(
      loadConfig({ ...base, PROTON_MCP_CALENDAR_URLS: "${user_config.x}" }).calendarUrls,
    ).toEqual([]);
  });

  it("splits on commas and whitespace and turns webcal into https", () => {
    const c = loadConfig({
      ...base,
      PROTON_MCP_CALENDAR_URLS:
        "https://a.example.com/x.ics, webcal://b.example.com/y.ics\nhttps://c.example.com/z",
    });
    expect(c.calendarUrls).toEqual([
      "https://a.example.com/x.ics",
      "https://b.example.com/y.ics",
      "https://c.example.com/z",
    ]);
  });

  it("refuses links that are not https, with credentials, or not links at all", () => {
    for (const bad of ["http://a.example.com/x.ics", "https://u:p@a.example.com/x", "nonsense"]) {
      expect(() => loadConfig({ ...base, PROTON_MCP_CALENDAR_URLS: bad })).toThrow(UserFacingError);
    }
  });
});

async function connect(calendarUrls: string[] = []) {
  const imap = new FakeImap();
  imap.addBox("INBOX", "\\Inbox");
  const server = createServer(imap, new FakeSmtp(), {
    downloadDir: "/tmp/x",
    dataDir: "/tmp/y",
    attachDirs: [],
    username: "me@proton.me",
    calendarUrls,
    send: {
      allow: false,
      allowlist: [],
      maxPerHour: 10,
      fromAddress: "me@proton.me",
      logPath: "/tmp/z",
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("contact and calendar tools over MCP", () => {
  it("registers both as read-only, marked experimental, closed-world without links", async () => {
    const tools = (await (await connect()).listTools()).tools;
    for (const name of ["search_contacts", "list_calendar_events"]) {
      const t = tools.find((x) => x.name === name);
      expect(t?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(t?.description).toContain("EXPERIMENTAL");
      expect(t?.description).toContain("Read-only");
    }
  });

  it("marks the calendar tool open-world when links are configured", async () => {
    const tools = (await (await connect(["https://a.example.com/x.ics"])).listTools()).tools;
    expect(tools.find((x) => x.name === "list_calendar_events")?.annotations?.openWorldHint).toBe(
      true,
    );
  });

  it("returns a tool error, not a protocol error, for a bad date", async () => {
    const r = await (
      await connect()
    ).callTool({ name: "list_calendar_events", arguments: { from: "soon" } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]?.text).toContain("not a date");
  });
});

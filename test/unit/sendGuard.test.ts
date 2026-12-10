import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SendGuard } from "../../src/safety/sendGuard.js";
import { SendLog, type SendLogEntry } from "../../src/safety/sendLog.js";

let dir: string;
let log: SendLog;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pmm-log-"));
  log = new SendLog(join(dir, "nested", "send-log.jsonl"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const entry = (at: Date, subject = "Hi"): SendLogEntry => ({
  at: at.toISOString(),
  from: "me@proton.me",
  to: ["a@b.com"],
  cc: [],
  bcc: [],
  subject,
  messageId: "<x@proton.me>",
});

describe("SendLog", () => {
  it("appends one JSON line per send and counts recent ones", async () => {
    await log.prepare();
    const now = new Date("2026-12-10T12:00:00Z");
    await log.append(entry(new Date(now.getTime() - 2 * 3600_000)));
    await log.append(entry(new Date(now.getTime() - 10 * 60_000)));
    await log.append(entry(now));
    expect(await log.countSince(new Date(now.getTime() - 3600_000))).toBe(2);
    const lines = (await readFile(log.path, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({ to: ["a@b.com"], subject: "Hi" });
  });

  it("records only metadata: no body or credential fields", async () => {
    await log.prepare();
    await log.append(entry(new Date(), "x".repeat(500)));
    const [line] = (await readFile(log.path, "utf8")).trim().split("\n");
    const parsed = JSON.parse(line!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      ["at", "bcc", "cc", "from", "messageId", "subject", "to"].sort(),
    );
    expect((parsed.subject as string).length).toBe(200);
  });

  it("keeps the file private on POSIX systems", async () => {
    if (process.platform === "win32") return;
    await log.prepare();
    await log.append(entry(new Date()));
    expect((await stat(log.path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "nested"))).mode & 0o777).toBe(0o700);
  });

  it("counts zero when the file does not exist and skips damaged lines", async () => {
    expect(await log.countSince(new Date(0))).toBe(0);
    await log.prepare();
    await log.append(entry(new Date()));
    const { appendFile } = await import("node:fs/promises");
    await appendFile(log.path, "not json\n\n");
    expect(await log.countSince(new Date(0))).toBe(1);
  });

  it("prepare fails with a clear error when the folder cannot be created", async () => {
    const bad = new SendLog(join(dir, "nested", "send-log.jsonl", "deeper", "x.jsonl"));
    await log.prepare();
    await expect(bad.prepare()).rejects.toThrow(/send log .* cannot be written/);
  });
});

describe("SendGuard", () => {
  const policy = { allow: true, allowlist: [] as string[], maxPerHour: 2 };

  it("refuses to send when sending is off and says how to turn it on", () => {
    const guard = new SendGuard({ ...policy, allow: false }, log);
    expect(() => guard.assertEnabled()).toThrow(/Sending is turned off/);
    try {
      guard.assertEnabled();
    } catch (e) {
      expect((e as { hint: string }).hint).toContain("PROTON_MCP_ALLOW_SEND=true");
    }
  });

  it("applies the allow list to every recipient", () => {
    const guard = new SendGuard({ ...policy, allowlist: ["ok.com"] }, log);
    expect(() => guard.assertRecipients(["a@ok.com"])).not.toThrow();
    expect(() => guard.assertRecipients(["a@ok.com", "b@bad.com"])).toThrow(/b@bad.com/);
    expect(() => guard.assertRecipients([])).toThrow(/no recipients/);
  });

  it("limits sends per hour using the log, so a restart does not reset it", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    await log.prepare();
    const guard = () => new SendGuard(policy, log, () => now);
    await log.append(entry(new Date(now.getTime() - 30 * 60_000)));
    await expect(guard().assertWithinRate()).resolves.toBeUndefined();
    await log.append(entry(new Date(now.getTime() - 5 * 60_000)));
    await expect(guard().assertWithinRate()).rejects.toThrow(/limit of 2 messages per hour/);
    // An hour later the older sends no longer count.
    const later = new SendGuard(policy, log, () => new Date(now.getTime() + 3600_000 + 60_000));
    await expect(later.assertWithinRate()).resolves.toBeUndefined();
  });
});

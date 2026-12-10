import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = { PROTON_BRIDGE_USERNAME: "me@proton.me", PROTON_BRIDGE_PASSWORD: "pw" };
const abs = (...p: string[]) => join(process.cwd(), ...p);

describe("sending configuration", () => {
  it("is off by default, with no allow list, from the Bridge username", () => {
    const c = loadConfig(base);
    expect(c.send).toMatchObject({
      allow: false,
      allowlist: [],
      maxPerHour: 10,
      fromAddress: "me@proton.me",
    });
    expect(c.attachDirs).toEqual([c.downloadDir]);
  });

  it("reads the switch in several spellings and treats blank or template values as unset", () => {
    for (const on of ["true", "TRUE", "1", "yes", "on"]) {
      expect(loadConfig({ ...base, PROTON_MCP_ALLOW_SEND: on }).send.allow).toBe(true);
    }
    for (const off of ["false", "0", "no", "", "${user_config.allow_send}"]) {
      expect(loadConfig({ ...base, PROTON_MCP_ALLOW_SEND: off }).send.allow).toBe(false);
    }
    expect(() => loadConfig({ ...base, PROTON_MCP_ALLOW_SEND: "maybe" })).toThrow(
      /must be true or false/,
    );
  });

  it("parses the allow list and fails on bad entries", () => {
    expect(
      loadConfig({ ...base, PROTON_MCP_SEND_ALLOWLIST: "a@b.com, example.org" }).send.allowlist,
    ).toEqual(["a@b.com", "example.org"]);
    expect(
      loadConfig({ ...base, PROTON_MCP_SEND_ALLOWLIST: "${user_config.send_allowlist}" }).send
        .allowlist,
    ).toEqual([]);
    expect(() => loadConfig({ ...base, PROTON_MCP_SEND_ALLOWLIST: "not valid@@" })).toThrow(
      /allow/i,
    );
  });

  it("uses PROTON_MCP_FROM_ADDRESS when valid and rejects an invalid one", () => {
    expect(loadConfig({ ...base, PROTON_MCP_FROM_ADDRESS: "alias@pm.me" }).send.fromAddress).toBe(
      "alias@pm.me",
    );
    expect(() => loadConfig({ ...base, PROTON_MCP_FROM_ADDRESS: "a@b.com\r\nBcc: x@y.z" })).toThrow(
      /not a valid email address/,
    );
  });

  it("has no from address when the username is not an address", () => {
    expect(loadConfig({ ...base, PROTON_BRIDGE_USERNAME: "plainuser" }).send.fromAddress).toBe(
      undefined,
    );
  });

  it("reads attachment folders split on the OS delimiter and requires absolute paths", () => {
    const a = abs("one");
    const b = abs("two");
    expect(
      loadConfig({ ...base, PROTON_MCP_ATTACH_DIRS: `${a}${delimiter}${b}` }).attachDirs,
    ).toEqual([a, b]);
    expect(() => loadConfig({ ...base, PROTON_MCP_ATTACH_DIRS: "relative/dir" })).toThrow(
      /not an absolute path/,
    );
  });

  it("validates the rate limit", () => {
    expect(loadConfig({ ...base, PROTON_MCP_MAX_SENDS_PER_HOUR: "3" }).send.maxPerHour).toBe(3);
    expect(() => loadConfig({ ...base, PROTON_MCP_MAX_SENDS_PER_HOUR: "0" })).toThrow();
  });
});

describe("attachment and download folders", () => {
  it("accepts a relative download folder and resolves it", () => {
    const c = loadConfig({ ...base, PROTON_MCP_DOWNLOAD_DIR: "mail-downloads" });
    expect(c.downloadDir).toBe(resolve("mail-downloads"));
    expect(c.attachDirs).toEqual([c.downloadDir]);
  });

  it("takes one existing folder whole, even if its path contains the delimiter", () => {
    const picked = abs(`Scans 10${delimiter}30`);
    const c = loadConfig(
      { ...base, PROTON_MCP_ATTACH_DIRS: picked },
      () => "",
      (p) => p === picked,
    );
    expect(c.attachDirs).toEqual([picked]);
  });
});

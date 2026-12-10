import { describe, expect, it } from "vitest";
import { defaultDataDir, loadConfig } from "../../src/config.js";
import { UserFacingError } from "../../src/util/errors.js";

const base = { PROTON_BRIDGE_USERNAME: "me@proton.me", PROTON_BRIDGE_PASSWORD: "bridge-pass" };

describe("loadConfig", () => {
  it("applies Bridge defaults", () => {
    const c = loadConfig(base);
    expect(c.bridge).toMatchObject({ host: "127.0.0.1", imapPort: 1143, smtpPort: 1025 });
    expect(c.bridge.ca).toBeUndefined();
  });

  it("reads ports from strings", () => {
    const c = loadConfig({ ...base, PROTON_BRIDGE_IMAP_PORT: "2143" });
    expect(c.bridge.imapPort).toBe(2143);
  });

  it("lists every missing setting in one error", () => {
    try {
      loadConfig({});
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(UserFacingError);
      const text = (err as UserFacingError).toText();
      expect(text).toContain("PROTON_BRIDGE_USERNAME");
      expect(text).toContain("PROTON_BRIDGE_PASSWORD is required");
    }
  });

  it("refuses non-local hosts", () => {
    expect(() => loadConfig({ ...base, PROTON_BRIDGE_HOST: "mail.example.com" })).toThrow(
      /only connects to Bridge on this computer/,
    );
  });

  it("loads the certificate file when configured", () => {
    const c = loadConfig({ ...base, PROTON_BRIDGE_CERT_PATH: "/x/cert.pem" }, () => "PEM");
    expect(c.bridge.ca).toBe("PEM");
  });

  it("treats an empty certificate path as unset", () => {
    const c = loadConfig({ ...base, PROTON_BRIDGE_CERT_PATH: "  " });
    expect(c.bridge.ca).toBeUndefined();
  });

  it("explains an unreadable certificate path", () => {
    const read = () => {
      throw new Error("ENOENT");
    };
    expect(() => loadConfig({ ...base, PROTON_BRIDGE_CERT_PATH: "/nope.pem" }, read)).toThrow(
      /Could not read the Bridge certificate/,
    );
  });

  it("treats unfilled extension placeholders as unset", () => {
    const c = loadConfig({
      ...base,
      PROTON_BRIDGE_CERT_PATH: "${user_config.cert_path}",
      PROTON_BRIDGE_IMAP_PORT: "${user_config.imap_port}",
    });
    expect(c.bridge.ca).toBeUndefined();
    expect(c.bridge.imapPort).toBe(1143);
  });

  it("still requires the password when its placeholder was not filled", () => {
    expect(() =>
      loadConfig({ ...base, PROTON_BRIDGE_PASSWORD: "${user_config.bridge_password}" }),
    ).toThrow(/PROTON_BRIDGE_PASSWORD is required/);
  });

  it("saves the trusted certificate under the data dir", () => {
    const c = loadConfig({ ...base, PROTON_MCP_DATA_DIR: "/data" });
    expect(c.bridge.certPinPath).toMatch(/[/\\]data[/\\]bridge-cert\.pem$/);
  });
});

describe("defaultDataDir", () => {
  it("follows each OS's convention", () => {
    expect(defaultDataDir({}, "linux", "/home/me")).toMatch(/\.config[/\\]proton-mail-mcp$/);
    expect(defaultDataDir({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/me")).toMatch(
      /xdg[/\\]proton-mail-mcp$/,
    );
    expect(defaultDataDir({}, "darwin", "/Users/me")).toMatch(
      /Application Support[/\\]proton-mail-mcp$/,
    );
    expect(defaultDataDir({ APPDATA: "C:\\AppData" }, "win32", "C:\\me")).toMatch(
      /proton-mail-mcp$/,
    );
  });
});

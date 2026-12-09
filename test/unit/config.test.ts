import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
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
});

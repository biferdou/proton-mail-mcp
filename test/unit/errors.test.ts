import { describe, expect, it } from "vitest";
import { explainConnectionError } from "../../src/util/errors.js";

describe("explainConnectionError", () => {
  it("explains Bridge not running", () => {
    const e = explainConnectionError({ code: "ECONNREFUSED" }, "127.0.0.1", 1143);
    expect(e.toText()).toMatch(/Bridge is installed, running and signed in/);
  });

  it("explains a bad Bridge password", () => {
    const e = explainConnectionError({ authenticationFailed: true }, "127.0.0.1", 1143);
    expect(e.toText()).toMatch(/not your Proton account password/);
  });

  it("explains certificate problems", () => {
    const e = explainConnectionError(
      { code: "DEPTH_ZERO_SELF_SIGNED_CERT", message: "self-signed certificate" },
      "127.0.0.1",
      1143,
    );
    expect(e.toText()).toMatch(/Export the certificate/);
  });

  it("explains a certificate that changed after it was trusted on first use", () => {
    const e = explainConnectionError(
      { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", message: "unable to verify" },
      "127.0.0.1",
      1143,
      "/home/me/.config/proton-mail-mcp/bridge-cert.pem",
    );
    expect(e.toText()).toMatch(/has changed/);
    expect(e.toText()).toContain("/home/me/.config/proton-mail-mcp/bridge-cert.pem");
  });
});

import { describe, expect, it } from "vitest";
import {
  BridgeSmtpAdapter,
  explainSendError,
  type SmtpTransport,
} from "../../src/adapters/smtp.js";
import type { Config } from "../../src/config.js";

const config: Config["bridge"] = {
  host: "127.0.0.1",
  imapPort: 1143,
  smtpPort: 1025,
  username: "me@proton.me",
  password: "super-secret-pw",
  ca: "PEM",
  certPinPath: "/mem/pin.pem",
};
const msg = { envelope: { from: "me@proton.me", to: ["a@b.com"] }, raw: Buffer.from("x") };

describe("BridgeSmtpAdapter", () => {
  it("connects lazily and only once", async () => {
    let made = 0;
    const sent: unknown[] = [];
    const transport: SmtpTransport = {
      sendMail: async (m) => {
        sent.push(m);
        return { accepted: ["a@b.com"], rejected: [] };
      },
      close: () => undefined,
    };
    const adapter = new BridgeSmtpAdapter(config, async () => {
      made++;
      return transport;
    });
    expect(made).toBe(0);
    await adapter.send(msg);
    await adapter.send(msg);
    expect(made).toBe(1);
    expect(sent).toHaveLength(2);
    expect(await adapter.send(msg)).toEqual({ accepted: ["a@b.com"], rejected: [] });
  });

  it("retries the connection after it failed", async () => {
    let n = 0;
    const adapter = new BridgeSmtpAdapter(config, async () => {
      if (n++ === 0) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      return { sendMail: async () => ({ accepted: ["a@b.com"], rejected: [] }), close() {} };
    });
    await expect(adapter.send(msg)).rejects.toThrow(/Could not reach Proton Mail Bridge/);
    await expect(adapter.send(msg)).resolves.toBeDefined();
  });

  it("maps SMTP failures to messages that never contain the password", async () => {
    const errors = [
      Object.assign(new Error("Invalid login: 535 bad super-secret-pw"), { code: "EAUTH" }),
      Object.assign(new Error("No recipients defined"), { code: "EENVELOPE" }),
      Object.assign(new Error("x"), { code: "EMESSAGE", response: "554 rejected" }),
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
    ];
    for (const err of errors) {
      const adapter = new BridgeSmtpAdapter(config, async () => ({
        sendMail: async () => {
          throw err;
        },
        close() {},
      }));
      const e = await adapter.send(msg).catch((x: Error) => x);
      expect((e as unknown as { toText(): string }).toText()).not.toContain("super-secret-pw");
    }
    expect(explainSendError(errors[3], "h", 1025).toText()).toContain("SMTP port");
    expect(explainSendError(errors[0], "h", 1025).message).toMatch(/rejected the username/);
    expect(explainSendError(errors[1], "h", 1025).message).toMatch(/did not accept the recipients/);
  });

  it("close is safe before and after use", async () => {
    const adapter = new BridgeSmtpAdapter(config, async () => ({
      sendMail: async () => ({ accepted: [], rejected: [] }),
      close() {},
    }));
    await adapter.close();
    await adapter.send(msg);
    await adapter.close();
  });
});

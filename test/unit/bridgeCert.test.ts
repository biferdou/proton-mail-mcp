import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchImapCertificate,
  filePinStore,
  isSelfSigned,
  resolvePinnedCertificate,
  type PinStore,
} from "../../src/tls/bridgeCert.js";
import { CA_SIGNED_CERT, SELF_SIGNED_CERT, SELF_SIGNED_KEY } from "../fixtures/certs.js";

function memoryStore(initial?: string): PinStore & { saved?: string } {
  const store: PinStore & { saved?: string } = {
    path: "/mem/bridge-cert.pem",
    saved: initial,
    read: () => store.saved,
    write: (pem) => {
      store.saved = pem;
    },
  };
  return store;
}

/** A tiny IMAP server that only knows STARTTLS, like Bridge's first exchange. */
function fakeBridge(): Promise<Server> {
  const server = createServer((socket) => {
    socket.write("* OK [CAPABILITY IMAP4rev1 STARTTLS] Proton Mail Bridge ready\r\n");
    socket.once("data", (d) => {
      expect(d.toString()).toBe("A1 STARTTLS\r\n");
      socket.write("A1 OK Begin TLS negotiation now\r\n");
      const tls = new TLSSocket(socket, {
        isServer: true,
        cert: SELF_SIGNED_CERT,
        key: SELF_SIGNED_KEY,
      });
      tls.on("error", () => undefined);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

describe("isSelfSigned", () => {
  it("accepts a self-signed certificate and rejects a CA-issued one", () => {
    expect(isSelfSigned(SELF_SIGNED_CERT)).toBe(true);
    expect(isSelfSigned(CA_SIGNED_CERT)).toBe(false);
    expect(isSelfSigned("not a cert")).toBe(false);
  });
});

describe("fetchImapCertificate", () => {
  it("reads the certificate after STARTTLS without logging in", async () => {
    server = await fakeBridge();
    const { port } = server.address() as AddressInfo;
    const pem = await fetchImapCertificate("127.0.0.1", port);
    expect(pem.replace(/\s/g, "")).toBe(SELF_SIGNED_CERT.replace(/\s/g, ""));
  });
});

describe("resolvePinnedCertificate", () => {
  it("returns the saved certificate without connecting", async () => {
    const store = memoryStore(SELF_SIGNED_CERT);
    const pem = await resolvePinnedCertificate("127.0.0.1", 1143, store, () => {
      throw new Error("should not connect");
    });
    expect(pem).toBe(SELF_SIGNED_CERT);
  });

  it("trusts and saves Bridge's certificate on first use", async () => {
    const store = memoryStore();
    const pem = await resolvePinnedCertificate(
      "127.0.0.1",
      1143,
      store,
      async () => SELF_SIGNED_CERT,
    );
    expect(pem).toBe(SELF_SIGNED_CERT);
    expect(store.saved).toBe(SELF_SIGNED_CERT);
  });

  it("refuses a certificate that is not self-signed", async () => {
    const store = memoryStore();
    await expect(
      resolvePinnedCertificate("127.0.0.1", 1143, store, async () => CA_SIGNED_CERT),
    ).rejects.toThrow(/does not look like Proton Mail Bridge/);
    expect(store.saved).toBeUndefined();
  });

  it("explains when Bridge is not running", async () => {
    const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    await expect(
      resolvePinnedCertificate("127.0.0.1", 1143, memoryStore(), async () => {
        throw err;
      }),
    ).rejects.toThrow(/Could not reach Proton Mail Bridge/);
  });
});

describe("filePinStore", () => {
  it("creates the folder and writes a private file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "pmm-")), "nested", "bridge-cert.pem");
    const store = filePinStore(path);
    expect(store.read()).toBeUndefined();
    store.write(SELF_SIGNED_CERT);
    expect(readFileSync(path, "utf8")).toBe(SELF_SIGNED_CERT);
    expect(store.read()).toBe(SELF_SIGNED_CERT);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

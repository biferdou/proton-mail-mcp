import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { dirname } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { UserFacingError } from "../util/errors.js";
import { logger } from "../util/logger.js";

/**
 * Proton Mail Bridge serves IMAP with a self-signed certificate. Rather than
 * making people export it by hand, we trust it on first use: the first time we
 * connect, we fetch the certificate Bridge presents on 127.0.0.1, check that it
 * is self-signed, and save it. Every later connection, including the first
 * real login, verifies TLS against that saved copy. If Bridge's certificate
 * ever changes, the connection fails loudly instead of silently trusting it.
 */

export interface PinStore {
  readonly path: string;
  read(): string | undefined;
  write(pem: string): void;
}

export function filePinStore(path: string): PinStore {
  return {
    path,
    read() {
      try {
        const pem = readFileSync(path, "utf8");
        return pem.includes("BEGIN CERTIFICATE") ? pem : undefined;
      } catch {
        return undefined;
      }
    },
    write(pem) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, pem, { mode: 0o600 });
    },
  };
}

export function derToPem(der: Buffer): string {
  const b64 = der.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${b64.replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;
}

/** True when the certificate signed itself, which is what Bridge's certificate does. */
export function isSelfSigned(pem: string): boolean {
  try {
    const cert = new X509Certificate(pem);
    return cert.checkIssued(cert) && cert.verify(cert.publicKey);
  } catch {
    return false;
  }
}

export function fingerprint(pem: string): string {
  return new X509Certificate(pem).fingerprint256;
}

export type CertFetcher = (host: string, port: number) => Promise<string>;

/**
 * Handles one chunk of the plain-text conversation before STARTTLS. Returns "wait" for
 * more data, a string to send, or "upgrade" once the server has agreed to STARTTLS.
 * Throws if the server says something unexpected.
 */
type Negotiate = (received: string) => "wait" | "upgrade" | { send: string };

/**
 * Connects in plain text, lets negotiate() ask for STARTTLS, then returns the certificate
 * the server presents, as PEM. No credentials are sent. The promise always settles: on
 * success, on any error, when the server hangs up, or after 10 seconds overall.
 */
function probeCertificate(host: string, port: number, negotiate: Negotiate): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket: Socket = netConnect({ host, port });
    let settled = false;
    const finish = (err: Error | undefined, pem?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(pem as string);
    };
    const fail = (err: Error) => finish(err);
    // A wall-clock limit: the socket's own idle timeout is cancelled when the peer hangs up.
    const timer = setTimeout(
      () => fail(new Error("Timed out talking to Proton Mail Bridge")),
      10_000,
    );
    socket.on("error", fail);
    socket.on("close", () =>
      fail(new Error("Proton Mail Bridge closed the connection before sending its certificate")),
    );
    const onData = (chunk: Buffer) => {
      let step: ReturnType<Negotiate>;
      try {
        step = negotiate(chunk.toString("latin1"));
      } catch (err) {
        return fail(err as Error);
      }
      if (step === "wait") return;
      if (step !== "upgrade") {
        socket.write(step.send);
        return;
      }
      socket.off("data", onData);
      // Verification is off for this probe only: we read the certificate and
      // disconnect without sending anything. The caller decides whether to trust it.
      const tls = tlsConnect({ socket, rejectUnauthorized: false });
      tls.once("secureConnect", () => {
        const raw = tls.getPeerCertificate().raw;
        tls.destroy();
        if (!raw) return fail(new Error("Bridge presented no certificate"));
        finish(undefined, derToPem(raw));
      });
      tls.once("error", fail);
    };
    socket.on("data", onData);
  });
}

/**
 * Opens a plain IMAP connection, upgrades it with STARTTLS and returns the
 * certificate the server presents, as PEM. No credentials are sent.
 */
export const fetchImapCertificate: CertFetcher = (host, port) => {
  let buffer = "";
  let stage: "greeting" | "starttls" = "greeting";
  return probeCertificate(host, port, (received) => {
    buffer += received;
    if (!buffer.includes("\r\n")) return "wait";
    const line = buffer.split("\r\n")[0] ?? "";
    buffer = "";
    if (stage === "greeting") {
      if (!line.startsWith("* OK")) throw new Error(`Unexpected IMAP greeting: ${line}`);
      stage = "starttls";
      return { send: "A1 STARTTLS\r\n" };
    }
    if (!line.startsWith("A1 OK")) throw new Error(`STARTTLS refused: ${line}`);
    return "upgrade";
  });
};

/**
 * The same probe over SMTP: read the greeting, EHLO, STARTTLS, then take the certificate.
 * Only used when no certificate has been saved yet (normally IMAP saves it first).
 */
export const fetchSmtpCertificate: CertFetcher = (host, port) => {
  let buffer = "";
  let stage: "greeting" | "ehlo" | "starttls" = "greeting";
  return probeCertificate(host, port, (received) => {
    buffer += received;
    const lines = buffer.split("\r\n");
    // A reply is complete when its last line has a space after the code ("250 ...").
    const last = lines.length > 1 ? lines[lines.length - 2] : undefined;
    if (last === undefined || !/^\d{3} /.test(last)) return "wait";
    buffer = "";
    if (stage === "greeting") {
      if (!last.startsWith("220")) throw new Error(`Unexpected SMTP greeting: ${last}`);
      stage = "ehlo";
      return { send: "EHLO localhost\r\n" };
    }
    if (stage === "ehlo") {
      if (!last.startsWith("250")) throw new Error(`EHLO refused: ${last}`);
      stage = "starttls";
      return { send: "STARTTLS\r\n" };
    }
    if (!last.startsWith("220")) throw new Error(`STARTTLS refused: ${last}`);
    return "upgrade";
  });
};

/**
 * Returns the certificate to verify Bridge against: the saved one if there is
 * one, otherwise Bridge's current certificate, which is then saved.
 */
export async function resolvePinnedCertificate(
  host: string,
  port: number,
  store: PinStore,
  fetchCert: CertFetcher = fetchImapCertificate,
  protocol: "IMAP" | "SMTP" = "IMAP",
): Promise<string> {
  const saved = store.read();
  if (saved) return saved;

  let pem: string;
  try {
    pem = await fetchCert(host, port);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e?.code === "ECONNREFUSED") {
      throw new UserFacingError(
        `Could not reach Proton Mail Bridge at ${host}:${port}.`,
        `Make sure Proton Mail Bridge is installed, running and signed in, and that the ${protocol} port in Bridge settings matches the one set for this extension.`,
      );
    }
    throw new UserFacingError(
      `Could not read Proton Mail Bridge's certificate: ${e?.message ?? String(err)}`,
    );
  }

  if (!isSelfSigned(pem)) {
    throw new UserFacingError(
      `The server on ${host}:${port} does not look like Proton Mail Bridge (its certificate is not self-signed).`,
      `Check the ${protocol} port in Bridge settings. If it is right, export Bridge's certificate and set its path in the settings.`,
    );
  }

  try {
    store.write(pem);
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, path: store.path },
      "Could not save Bridge certificate",
    );
  }
  logger.info(
    { fingerprint: fingerprint(pem), path: store.path },
    "Trusted Proton Mail Bridge's certificate on first use",
  );
  return pem;
}

import { createTransport } from "nodemailer";
import type { Config } from "../config.js";
import { fetchSmtpCertificate, filePinStore, resolvePinnedCertificate } from "../tls/bridgeCert.js";
import { explainConnectionError, UserFacingError } from "../util/errors.js";
import { logger } from "../util/logger.js";

export interface OutgoingMessage {
  /** Who the server is told it is from and to. Headers inside raw do not decide delivery. */
  envelope: { from: string; to: string[] };
  /** Complete RFC 822 message, already without any Bcc header. */
  raw: Buffer;
}

export interface SendReceipt {
  accepted: string[];
  rejected: string[];
}

/** What the services need from SMTP. Lets tests swap in a fake. */
export interface SmtpAdapter {
  send(message: OutgoingMessage): Promise<SendReceipt>;
  close(): Promise<void>;
}

/** The part of a nodemailer transport this adapter uses. */
export interface SmtpTransport {
  sendMail(message: {
    envelope: { from: string; to: string[] };
    raw: Buffer;
  }): Promise<{ accepted: unknown[]; rejected: unknown[] }>;
  close(): void;
}

/** Opens the SMTP transport. Swapped in integration tests to reach a plain test server. */
export type SmtpConnector = () => Promise<SmtpTransport>;

/**
 * Sends through Proton Mail Bridge with STARTTLS. TLS is always verified, against Bridge's
 * exported certificate when configured, otherwise the one saved on first use. The transport
 * is created on the first send, so the server starts even when Bridge is not running.
 */
export class BridgeSmtpAdapter implements SmtpAdapter {
  private transport: Promise<SmtpTransport> | undefined;

  constructor(
    private readonly config: Config["bridge"],
    private readonly connector: SmtpConnector = () => bridgeTransport(config),
  ) {}

  async send(message: OutgoingMessage): Promise<SendReceipt> {
    const { host, smtpPort, ca } = this.config;
    let transport: SmtpTransport;
    try {
      this.transport ??= this.connector();
      transport = await this.transport;
    } catch (err) {
      this.transport = undefined;
      throw err instanceof UserFacingError ? err : explainConnectionError(err, host, smtpPort);
    }
    try {
      const info = await transport.sendMail({ envelope: message.envelope, raw: message.raw });
      return { accepted: info.accepted.map(String), rejected: info.rejected.map(String) };
    } catch (err) {
      throw explainSendError(err, host, smtpPort, ca ? undefined : this.config.certPinPath);
    }
  }

  async close(): Promise<void> {
    const pending = this.transport;
    this.transport = undefined;
    if (pending) (await pending.catch(() => undefined))?.close();
  }
}

/** Maps nodemailer's errors to something a person can act on. Never includes credentials. */
export function explainSendError(
  err: unknown,
  host: string,
  port: number,
  pinnedCertPath?: string,
): UserFacingError {
  const e = err as { code?: string; response?: string; message?: string };
  if (e?.code === "EENVELOPE") {
    return new UserFacingError(
      `Proton Mail Bridge did not accept the recipients: ${e.message ?? "unknown reason"}`,
      "Check the addresses. Nothing was sent.",
    );
  }
  if (e?.code === "EAUTH") {
    return new UserFacingError(
      "Proton Mail Bridge rejected the username or password for sending.",
      "Use the mailbox password that Bridge shows for this account (not your Proton account password), and the username Bridge shows.",
    );
  }
  if (e?.code === "EMESSAGE" || /^5\d\d/.test(e?.response ?? "")) {
    return new UserFacingError(
      `Proton Mail Bridge refused the message: ${(e?.response ?? e?.message ?? "unknown reason").slice(0, 300)}`,
      "Nothing was sent.",
    );
  }
  return explainConnectionError(err, host, port, pinnedCertPath, "SMTP");
}

async function bridgeTransport(config: Config["bridge"]): Promise<SmtpTransport> {
  const { host, smtpPort, username, password, certPinPath } = config;
  const ca =
    config.ca ??
    (await resolvePinnedCertificate(
      host,
      smtpPort,
      filePinStore(certPinPath),
      fetchSmtpCertificate,
      "SMTP",
    ));
  const transport = createTransport({
    host,
    port: smtpPort,
    secure: false,
    requireTLS: true, // never fall back to plain text
    tls: { ca, servername: host === "127.0.0.1" ? undefined : host },
    auth: { user: username, pass: password },
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  logger.debug("SMTP transport ready");
  return transport;
}

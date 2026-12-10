import { ImapFlow } from "imapflow";
import type { Config } from "../config.js";
import { filePinStore, resolvePinnedCertificate } from "../tls/bridgeCert.js";
import { explainConnectionError } from "../util/errors.js";
import { logger } from "../util/logger.js";

/** A mailbox as reported by IMAP, before Proton-specific interpretation. */
export interface RawMailbox {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
  flags: string[];
  messages?: number;
  unseen?: number;
}

/** The subset of IMAP operations the services need. Lets tests swap in a fake. */
export interface ImapAdapter {
  listMailboxes(): Promise<RawMailbox[]>;
  close(): Promise<void>;
}

/**
 * Keeps one long-lived connection to Proton Mail Bridge and reconnects on demand.
 * TLS is always verified: against Bridge's exported certificate when configured,
 * otherwise against the certificate saved the first time we connected.
 */
export class BridgeImapAdapter implements ImapAdapter {
  private client: ImapFlow | undefined;
  private connecting: Promise<ImapFlow> | undefined;

  constructor(private readonly config: Config["bridge"]) {}

  private async connection(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const { host, imapPort, username, password, certPinPath } = this.config;
      const pinned = !this.config.ca;
      const ca =
        this.config.ca ??
        (await resolvePinnedCertificate(host, imapPort, filePinStore(certPinPath)));
      const client = new ImapFlow({
        host,
        port: imapPort,
        secure: false, // Bridge uses STARTTLS on its IMAP port by default
        doSTARTTLS: true,
        auth: { user: username, pass: password },
        tls: { ca, servername: host === "127.0.0.1" ? undefined : host },
        logger: false,
        disableAutoIdle: true,
      });
      client.on("error", (err: Error) =>
        logger.warn({ err: err.message }, "IMAP connection error"),
      );
      client.on("close", () => logger.debug("IMAP connection closed"));
      try {
        await client.connect();
      } catch (err) {
        throw explainConnectionError(err, host, imapPort, pinned ? certPinPath : undefined);
      }
      logger.info("Connected to Proton Mail Bridge over IMAP");
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = undefined;
    });

    return this.connecting;
  }

  async listMailboxes(): Promise<RawMailbox[]> {
    const client = await this.connection();
    const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
    return boxes.map((b) => ({
      path: b.path,
      name: b.name,
      delimiter: b.delimiter,
      specialUse: b.specialUse || undefined,
      flags: [...(b.flags ?? [])],
      messages: b.status?.messages,
      unseen: b.status?.unseen,
    }));
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client?.usable) await client.logout().catch(() => undefined);
  }
}

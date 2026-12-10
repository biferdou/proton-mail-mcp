import { ImapFlow } from "imapflow";
import type { MessageEnvelopeObject, MessageStructureObject, SearchObject } from "imapflow";
import type { Config } from "../config.js";
import { filePinStore, resolvePinnedCertificate } from "../tls/bridgeCert.js";
import { explainConnectionError, UserFacingError } from "../util/errors.js";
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

export type SearchQuery = SearchObject;
export type RawEnvelope = MessageEnvelopeObject;
export type RawStructure = MessageStructureObject;

/** Cheap per-message data used for lists: no body. */
export interface RawSummary {
  uid: number;
  flags: string[];
  internalDate?: Date;
  size?: number;
  envelope?: RawEnvelope;
  structure?: RawStructure;
  /** Raw References header value, if the message has one. */
  references?: string;
}

/** Operations on one open (read-only) mailbox. UIDs are only valid for this mailbox. */
export interface MailboxSession {
  path: string;
  uidValidity: string;
  exists: number;
  search(query: SearchQuery): Promise<number[]>;
  /** Internal dates for the given UIDs, used for sorting. */
  fetchDates(uids: number[]): Promise<Map<number, Date>>;
  fetchSummaries(uids: number[]): Promise<RawSummary[]>;
  /** Raw RFC 822 source, optionally only the first maxBytes. Undefined if the UID is gone. */
  fetchSource(uid: number, maxBytes?: number): Promise<Buffer | undefined>;
}

/** The subset of IMAP operations the services need. Lets tests swap in a fake. */
export interface ImapAdapter {
  listMailboxes(): Promise<RawMailbox[]>;
  /** Opens a mailbox read-only, so reading never marks mail as read, and runs fn while it is open. */
  withMailbox<T>(path: string, fn: (box: MailboxSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Opens the IMAP connection. Swapped in integration tests to reach a plain test server. */
export type ImapConnector = () => Promise<ImapFlow>;

const uidSet = (uids: number[]) => uids.join(",");

/**
 * Keeps one long-lived connection to Proton Mail Bridge and reconnects on demand.
 * TLS is always verified: against Bridge's exported certificate when configured,
 * otherwise against the certificate saved the first time we connected.
 */
export class BridgeImapAdapter implements ImapAdapter {
  private client: ImapFlow | undefined;
  private connecting: Promise<ImapFlow> | undefined;

  constructor(
    private readonly config: Config["bridge"],
    private readonly connector: ImapConnector = () => connectToBridge(config),
  ) {}

  private async connection(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = this.connector()
      .then((client) => {
        this.client = client;
        return client;
      })
      .finally(() => {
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

  async withMailbox<T>(path: string, fn: (box: MailboxSession) => Promise<T>): Promise<T> {
    const client = await this.connection();
    let lock;
    try {
      lock = await client.getMailboxLock(path, { readOnly: true });
    } catch (err) {
      throw new UserFacingError(
        `Could not open the folder "${path}".`,
        `Use a path exactly as list_folders shows it, for example INBOX, Sent, Archive or Folders/Work. (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    try {
      const mailbox = client.mailbox;
      const session: MailboxSession = {
        path,
        uidValidity: mailbox ? String(mailbox.uidValidity) : "0",
        exists: mailbox ? mailbox.exists : 0,
        search: async (query) => (await client.search(query, { uid: true })) || [],
        fetchDates: async (uids) => {
          const dates = new Map<number, Date>();
          if (uids.length === 0) return dates;
          for await (const m of client.fetch(uidSet(uids), { internalDate: true }, { uid: true })) {
            if (m.internalDate) dates.set(m.uid, new Date(m.internalDate));
          }
          return dates;
        },
        fetchSummaries: async (uids) => {
          if (uids.length === 0) return [];
          const out: RawSummary[] = [];
          const query = {
            flags: true,
            internalDate: true,
            size: true,
            envelope: true,
            bodyStructure: true,
            headers: ["references"],
          };
          for await (const m of client.fetch(uidSet(uids), query, { uid: true })) {
            out.push({
              uid: m.uid,
              flags: [...(m.flags ?? [])],
              internalDate: m.internalDate ? new Date(m.internalDate) : undefined,
              size: m.size,
              envelope: m.envelope,
              structure: m.bodyStructure,
              references: parseHeaderValue(m.headers, "references"),
            });
          }
          return out;
        },
        fetchSource: async (uid, maxBytes) => {
          const m = await client.fetchOne(
            String(uid),
            { source: maxBytes ? { start: 0, maxLength: maxBytes } : true },
            { uid: true },
          );
          return m ? m.source : undefined;
        },
      };
      return await fn(session);
    } finally {
      lock.release();
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client?.usable) await client.logout().catch(() => undefined);
  }
}

/** Connects to Proton Mail Bridge with STARTTLS, verifying its certificate. */
async function connectToBridge(config: Config["bridge"]): Promise<ImapFlow> {
  const { host, imapPort, username, password, certPinPath } = config;
  const pinned = !config.ca;
  const ca =
    config.ca ?? (await resolvePinnedCertificate(host, imapPort, filePinStore(certPinPath)));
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
  client.on("error", (err: Error) => logger.warn({ err: err.message }, "IMAP connection error"));
  client.on("close", () => logger.debug("IMAP connection closed"));
  try {
    await client.connect();
  } catch (err) {
    throw explainConnectionError(err, host, imapPort, pinned ? certPinPath : undefined);
  }
  logger.info("Connected to Proton Mail Bridge over IMAP");
  return client;
}

/** Reads one unfolded header value from a raw header block. */
export function parseHeaderValue(raw: Buffer | undefined, name: string): string | undefined {
  if (!raw) return undefined;
  const text = raw.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:\\s*(.*)$`, "im");
  const match = re.exec(text);
  return match?.[1]?.trim() || undefined;
}

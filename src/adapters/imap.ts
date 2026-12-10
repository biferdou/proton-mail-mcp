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

/** Where copied or moved messages ended up, when the server reports it (UIDPLUS COPYUID). */
export interface CopyResult {
  /** UIDVALIDITY of the destination mailbox. */
  uidValidity?: string;
  /** Source UID to destination UID. Empty when the server did not say. */
  uidMap: Map<number, number>;
}

/** Where an appended message landed, when the server says (UIDPLUS APPENDUID). */
export interface AppendResult {
  uidValidity?: string;
  uid?: number;
}

export interface OpenOptions {
  /** Open the mailbox for writing. Needed for flags, move and expunge. Default: read-only. */
  writable?: boolean;
}

/** Operations on one open mailbox. UIDs are only valid for this mailbox. */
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
  /**
   * One MIME part (a part number from the message's body structure, such as "2.1"), with the
   * transfer encoding and, for text, the charset already decoded. At most maxBytes.
   * Undefined if the message or part is gone.
   */
  fetchPart(uid: number, part: string, maxBytes: number): Promise<Buffer | undefined>;

  // Writes. All but copyTo throw unless the mailbox was opened with { writable: true }.
  /** Adds flags such as \\Seen to exactly these UIDs. Touches nothing else. */
  addFlags(uids: number[], flags: string[]): Promise<void>;
  removeFlags(uids: number[], flags: string[]): Promise<void>;
  /** Copies messages into another mailbox. Works on a read-only mailbox; the source is unchanged. */
  copyTo(uids: number[], destination: string): Promise<CopyResult>;
  /** Moves messages into another mailbox. */
  moveTo(uids: number[], destination: string): Promise<CopyResult>;
  /**
   * Removes exactly these UIDs from this mailbox (UID EXPUNGE). Never expunges other
   * \\Deleted messages: refuses to run on a server without UIDPLUS.
   */
  expunge(uids: number[]): Promise<void>;
}

/** The subset of IMAP operations the services need. Lets tests swap in a fake. */
export interface ImapAdapter {
  listMailboxes(): Promise<RawMailbox[]>;
  /**
   * Opens a mailbox and runs fn while it is open. Read-only unless options.writable is set,
   * so reading never marks mail as read.
   */
  withMailbox<T>(
    path: string,
    fn: (box: MailboxSession) => Promise<T>,
    options?: OpenOptions,
  ): Promise<T>;
  /** Creates a mailbox. created is false if it already existed. */
  createMailbox(path: string): Promise<{ created: boolean }>;
  /** Stores a raw RFC 822 message in a mailbox (IMAP APPEND), for example a draft. */
  append(path: string, source: Buffer, flags: string[]): Promise<AppendResult>;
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

  async createMailbox(path: string): Promise<{ created: boolean }> {
    const client = await this.connection();
    try {
      const r = await client.mailboxCreate(path);
      return { created: r.created };
    } catch (err) {
      throw new UserFacingError(
        `Could not create "${path}".`,
        `Bridge refused it, often because the name is not allowed or a parent folder is missing. (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  async append(path: string, source: Buffer, flags: string[]): Promise<AppendResult> {
    const client = await this.connection();
    try {
      const r = await client.append(path, source, flags, new Date());
      if (!r) throw new Error("the server did not accept the message");
      return {
        uidValidity: r.uidValidity === undefined ? undefined : String(r.uidValidity),
        uid: r.uid,
      };
    } catch (err) {
      throw new UserFacingError(
        `Could not save the message in "${path}".`,
        `Bridge refused it. (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  async withMailbox<T>(
    path: string,
    fn: (box: MailboxSession) => Promise<T>,
    options: OpenOptions = {},
  ): Promise<T> {
    const writable = options.writable === true;
    const client = await this.connection();
    let lock;
    try {
      lock = await client.getMailboxLock(path, { readOnly: !writable });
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
        fetchPart: async (uid, part, maxBytes) => {
          const d = await client.download(String(uid), part, { uid: true, maxBytes });
          if (!d.content) return undefined;
          const chunks: Buffer[] = [];
          for await (const chunk of d.content) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks);
        },
        addFlags: async (uids, flags) => {
          requireWritable(writable);
          if (uids.length === 0) return;
          if (!(await client.messageFlagsAdd(uidSet(uids), flags, { uid: true }))) {
            throw new UserFacingError("The server refused to change the message flags.");
          }
        },
        removeFlags: async (uids, flags) => {
          requireWritable(writable);
          if (uids.length === 0) return;
          if (!(await client.messageFlagsRemove(uidSet(uids), flags, { uid: true }))) {
            throw new UserFacingError("The server refused to change the message flags.");
          }
        },
        copyTo: async (uids, destination) => {
          if (uids.length === 0) return { uidMap: new Map() };
          const r = await client.messageCopy(uidSet(uids), destination, { uid: true });
          if (!r) throw new UserFacingError(`The server refused to copy into "${destination}".`);
          return toCopyResult(r);
        },
        moveTo: async (uids, destination) => {
          requireWritable(writable);
          if (uids.length === 0) return { uidMap: new Map() };
          if (client.capabilities.has("MOVE")) {
            const r = await client.messageMove(uidSet(uids), destination, { uid: true });
            if (!r) throw new UserFacingError(`The server refused to move into "${destination}".`);
            return toCopyResult(r);
          }
          // No MOVE: copy, then remove only the copied UIDs from here. Check first that
          // they can be removed, or a failed move would leave a copy behind.
          requireUidPlus(client);
          const r = await client.messageCopy(uidSet(uids), destination, { uid: true });
          if (!r) throw new UserFacingError(`The server refused to copy into "${destination}".`);
          await expungeUids(client, uids);
          return toCopyResult(r);
        },
        expunge: async (uids) => {
          requireWritable(writable);
          await expungeUids(client, uids);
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

function requireWritable(writable: boolean): void {
  if (!writable) throw new Error("Internal error: this mailbox was opened read-only.");
}

function toCopyResult(r: { uidValidity?: bigint; uidMap?: Map<number, number> }): CopyResult {
  return {
    uidValidity: r.uidValidity === undefined ? undefined : String(r.uidValidity),
    uidMap: r.uidMap ?? new Map(),
  };
}

/** UID EXPUNGE for exactly these UIDs. Without UIDPLUS a plain EXPUNGE would hit other \\Deleted mail. */
function requireUidPlus(client: ImapFlow): void {
  if (!client.capabilities.has("UIDPLUS")) {
    throw new UserFacingError(
      "This server cannot remove specific messages safely (no UIDPLUS), so nothing was changed.",
    );
  }
}

async function expungeUids(client: ImapFlow, uids: number[]): Promise<void> {
  if (uids.length === 0) return;
  requireUidPlus(client);
  if (!(await client.messageDelete(uidSet(uids), { uid: true }))) {
    throw new UserFacingError("The server refused to remove the messages.");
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

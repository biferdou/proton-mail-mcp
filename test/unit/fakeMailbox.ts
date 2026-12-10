import type {
  AppendResult,
  ImapAdapter,
  MailboxSession,
  RawEnvelope,
  RawMailbox,
  RawStructure,
  RawSummary,
  SearchQuery,
} from "../../src/adapters/imap.js";

export interface StoredMessage {
  uid: number;
  date: Date;
  envelope: RawEnvelope;
  structure?: RawStructure;
  /** Decoded MIME parts by part number. */
  parts: Map<string, string>;
}

/** A read-only in-memory mailbox set with envelopes, body structures and parts. */
export class FakeMailbox implements ImapAdapter {
  boxes = new Map<string, { specialUse?: string; messages: StoredMessage[] }>();
  /** Every fetchPart call, as "path:uid:part". */
  partFetches: string[] = [];
  /** Every search query seen. */
  searches: SearchQuery[] = [];

  addBox(path: string, specialUse?: string) {
    this.boxes.set(path, { specialUse, messages: [] });
  }

  add(
    path: string,
    m: {
      date: Date;
      from?: [string | undefined, string][];
      to?: [string | undefined, string][];
      cc?: [string | undefined, string][];
      subject?: string;
      messageId?: string;
      structure?: RawStructure;
      parts?: Record<string, string>;
    },
  ): StoredMessage {
    const box = this.boxes.get(path);
    if (!box) throw new Error(`no box ${path}`);
    const addr = (l?: [string | undefined, string][]) =>
      l?.map(([name, a]) => ({ name, address: a }));
    const stored: StoredMessage = {
      uid: box.messages.length + 1,
      date: m.date,
      envelope: {
        date: m.date,
        subject: m.subject ?? "",
        messageId: m.messageId ? `<${m.messageId}>` : undefined,
        from: addr(m.from),
        to: addr(m.to),
        cc: addr(m.cc),
      },
      structure: m.structure,
      parts: new Map(Object.entries(m.parts ?? {})),
    };
    box.messages.push(stored);
    return stored;
  }

  async listMailboxes(): Promise<RawMailbox[]> {
    return [...this.boxes.entries()].map(([path, b]) => ({
      path,
      name: path,
      delimiter: "/",
      specialUse: b.specialUse,
      flags: [],
    }));
  }

  async createMailbox() {
    return { created: false };
  }

  async append(): Promise<AppendResult> {
    return {};
  }

  async withMailbox<T>(path: string, fn: (box: MailboxSession) => Promise<T>): Promise<T> {
    const box = this.boxes.get(path);
    if (!box) {
      const { UserFacingError } = await import("../../src/util/errors.js");
      throw new UserFacingError(`Could not open the folder "${path}".`);
    }
    const unsupported = async (): Promise<never> => {
      throw new Error("not supported by FakeMailbox");
    };
    const session: MailboxSession = {
      path,
      uidValidity: "1",
      exists: box.messages.length,
      search: async (q) => {
        this.searches.push(q);
        return box.messages.filter((m) => !q.since || m.date >= q.since).map((m) => m.uid);
      },
      fetchDates: async (uids) =>
        new Map(box.messages.filter((m) => uids.includes(m.uid)).map((m) => [m.uid, m.date])),
      fetchSummaries: async (uids): Promise<RawSummary[]> =>
        box.messages
          .filter((m) => uids.includes(m.uid))
          .map((m) => ({
            uid: m.uid,
            flags: [],
            internalDate: m.date,
            envelope: m.envelope,
            structure: m.structure,
          })),
      fetchSource: async () => undefined,
      fetchPart: async (uid, part, maxBytes) => {
        this.partFetches.push(`${path}:${uid}:${part}`);
        const text = box.messages.find((m) => m.uid === uid)?.parts.get(part);
        return text === undefined ? undefined : Buffer.from(text).subarray(0, maxBytes);
      },
      addFlags: unsupported,
      removeFlags: unsupported,
      copyTo: unsupported,
      moveTo: unsupported,
      expunge: unsupported,
    };
    return fn(session);
  }

  async close() {}
}

/** A multipart/mixed message with a text body and one calendar part (part 2). */
export const inviteStructure = (type = "text/calendar"): RawStructure =>
  ({
    type: "multipart/mixed",
    childNodes: [
      { part: "1", type: "text/plain" },
      { part: "2", type },
    ],
  }) as unknown as RawStructure;

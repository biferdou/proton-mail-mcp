import type {
  AppendResult,
  CopyResult,
  ImapAdapter,
  MailboxSession,
  OpenOptions,
  RawMailbox,
  RawSummary,
  SearchQuery,
} from "../../src/adapters/imap.js";

export interface FakeMessage {
  uid: number;
  messageId: string;
  subject: string;
  flags: Set<string>;
  /** Raw RFC 822 source, for messages that tests read back. */
  source?: Buffer;
}

interface FakeBox {
  uidValidity: string;
  nextUid: number;
  messages: FakeMessage[];
  specialUse?: string;
}

/** In-memory IMAP server: enough of withMailbox to test organize operations. */
export class FakeImap implements ImapAdapter {
  boxes = new Map<string, FakeBox>();
  /** Every open: path and whether it was writable. */
  opens: { path: string; writable: boolean }[] = [];
  /** Every expunge call: path and the exact UIDs. */
  expunges: { path: string; uids: number[] }[] = [];
  /** When false, copy/move do not report new UIDs. */
  reportUids = true;
  /** Paths whose next write throws. */
  failOn = new Set<string>();

  addBox(path: string, specialUse?: string): FakeBox {
    const box: FakeBox = { uidValidity: "100", nextUid: 1, messages: [], specialUse };
    this.boxes.set(path, box);
    return box;
  }

  add(
    path: string,
    messageId: string,
    subject = "Subject " + messageId,
    flags: string[] = [],
    source?: Buffer,
  ) {
    const box = this.boxes.get(path) ?? this.addBox(path);
    const m: FakeMessage = {
      uid: box.nextUid++,
      messageId,
      subject,
      flags: new Set(flags),
      source,
    };
    box.messages.push(m);
    return m;
  }

  async listMailboxes(): Promise<RawMailbox[]> {
    return [...this.boxes.entries()].map(([path, b]) => ({
      path,
      name: path.split("/").at(-1) ?? path,
      delimiter: "/",
      specialUse: b.specialUse,
      flags: [],
    }));
  }

  async createMailbox(path: string) {
    if (this.boxes.has(path)) return { created: false };
    this.addBox(path);
    return { created: true };
  }

  /** Every append: path, flags and the stored message. */
  appends: { path: string; flags: string[]; source: Buffer }[] = [];
  /** When false, append does not report the new UID (a server without UIDPLUS). */
  reportAppendUid = true;

  async append(path: string, source: Buffer, flags: string[]): Promise<AppendResult> {
    const box = this.boxes.get(path);
    if (!box) {
      const { UserFacingError } = await import("../../src/util/errors.js");
      throw new UserFacingError(`Could not save the message in "${path}".`);
    }
    const text = source.toString("utf8");
    const id = /^message-id:\s*<([^>]+)>/im.exec(text)?.[1] ?? "";
    const subject = /^subject:\s*(.*)$/im.exec(text)?.[1] ?? "";
    const m = this.add(path, id, subject, flags, source);
    this.appends.push({ path, flags, source });
    return this.reportAppendUid ? { uidValidity: box.uidValidity, uid: m.uid } : {};
  }

  async withMailbox<T>(
    path: string,
    fn: (box: MailboxSession) => Promise<T>,
    options: OpenOptions = {},
  ): Promise<T> {
    const writable = options.writable === true;
    const box = this.boxes.get(path);
    this.opens.push({ path, writable });
    if (!box) {
      const { UserFacingError } = await import("../../src/util/errors.js");
      throw new UserFacingError(`Could not open the folder "${path}".`);
    }
    const need = () => {
      if (!writable) throw new Error("read-only mailbox");
      if (this.failOn.has(path)) throw new Error("server said no");
    };
    const copy = (uids: number[], dest: string, remove: boolean): CopyResult => {
      const target = this.boxes.get(dest);
      if (!target) throw new Error("no such destination");
      const uidMap = new Map<number, number>();
      for (const m of box.messages.filter((x) => uids.includes(x.uid))) {
        const n: FakeMessage = { ...m, uid: target.nextUid++, flags: new Set(m.flags) };
        target.messages.push(n);
        uidMap.set(m.uid, n.uid);
      }
      if (remove) box.messages = box.messages.filter((x) => !uids.includes(x.uid));
      return this.reportUids ? { uidValidity: target.uidValidity, uidMap } : { uidMap: new Map() };
    };
    const byUid = (uids: number[]) => box.messages.filter((m) => uids.includes(m.uid));
    const session: MailboxSession = {
      path,
      uidValidity: box.uidValidity,
      exists: box.messages.length,
      search: async (q: SearchQuery) => {
        const id = q.header?.["message-id"];
        const wanted = typeof id === "string" ? id : undefined;
        return box.messages
          .filter((m) => !wanted || m.messageId.toLowerCase().includes(wanted.toLowerCase()))
          .map((m) => m.uid);
      },
      fetchDates: async () => new Map(),
      fetchSummaries: async (uids): Promise<RawSummary[]> =>
        byUid(uids).map((m) => ({
          uid: m.uid,
          flags: [...m.flags],
          envelope: {
            messageId: m.source
              ? /^message-id:\s*(<[^>]+>)/im.exec(m.source.toString())?.[1]
              : m.messageId
                ? `<${m.messageId}>`
                : undefined,
            subject: m.subject,
          },
        })),
      fetchSource: async (uid) => byUid([uid])[0]?.source,
      fetchPart: async () => undefined,
      addFlags: async (uids, flags) => {
        need();
        for (const m of byUid(uids)) flags.forEach((f) => m.flags.add(f));
      },
      removeFlags: async (uids, flags) => {
        need();
        for (const m of byUid(uids)) flags.forEach((f) => m.flags.delete(f));
      },
      copyTo: async (uids, dest) => copy(uids, dest, false),
      moveTo: async (uids, dest) => {
        need();
        return copy(uids, dest, true);
      },
      expunge: async (uids) => {
        need();
        this.expunges.push({ path, uids: [...uids] });
        box.messages = box.messages.filter((m) => !uids.includes(m.uid));
      },
    };
    return fn(session);
  }

  async close() {}
}

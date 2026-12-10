import type { ImapAdapter, RawSummary } from "../adapters/imap.js";
import { logger } from "../util/logger.js";
import type { FolderService } from "./FolderService.js";

/** One person, merged from every message that mentions their address. */
export interface Contact {
  name?: string;
  address: string;
  /** Messages you sent to them. */
  sentCount: number;
  /** Messages they sent you, or that you were both on. */
  receivedCount: number;
  lastContact?: Date;
  /** Higher means closer. Only meaningful for ordering. */
  score: number;
  /** Looks like an automatic sender (no-reply, notifications). Ranked last. */
  automated: boolean;
}

/** How far back messages are read, and how many per folder, so the index stays fast. */
const WINDOW_DAYS = 365;
const MAX_MESSAGES_PER_FOLDER = 500;
const BATCH = 100;
/** The index is rebuilt when a search comes in after this long. */
const TTL_MS = 10 * 60 * 1000;
/** Older mail counts half as much every this many days. */
const HALF_LIFE_DAYS = 90;
const DAY_MS = 86_400_000;

const AUTOMATED =
  /(^|[._+-])(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|noreply)([._+-]|@)|^(notify|alerts?|newsletter|news|info|mailer|automated?|system)@/i;

/** The weights: writing to someone says the most about them. */
const WEIGHT = { to: 1, cc: 0.5, from: 0.3, otherRecipient: 0.1 };

interface Draft {
  address: string;
  names: Map<string, { count: number; lastMs: number }>;
  sentCount: number;
  receivedCount: number;
  lastMs: number;
  score: number;
}

export class ContactService {
  private cache: { at: number; contacts: Contact[] } | undefined;
  private building: Promise<Contact[]> | undefined;
  private readonly self: Set<string>;

  constructor(
    private readonly imap: ImapAdapter,
    private readonly folders: FolderService,
    /** Your own addresses. They never show up as contacts. */
    selfAddresses: string[],
    private readonly now: () => number = Date.now,
  ) {
    this.self = new Set(selfAddresses.map((a) => a.toLowerCase()));
  }

  /** Contacts matching every word of the query in the name or address, closest first. */
  async search(query: string, limit: number): Promise<{ contacts: Contact[]; total: number }> {
    const all = await this.index();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches: { contact: Contact; rank: number }[] = [];
    for (const contact of all) {
      const name = (contact.name ?? "").toLowerCase();
      const address = contact.address;
      const local = address.split("@")[0] ?? address;
      let boost = 1;
      let ok = true;
      for (const w of words) {
        if (!name.includes(w) && !address.includes(w)) {
          ok = false;
          break;
        }
        // A match at the start of a name word or of the address reads as "this is the one".
        if (name.split(/[\s,.'-]+/).some((p) => p.startsWith(w)) || local.startsWith(w)) boost += 1;
      }
      if (ok) matches.push({ contact, rank: contact.score * boost });
    }
    matches.sort((a, b) => b.rank - a.rank || a.contact.address.localeCompare(b.contact.address));
    return { contacts: matches.slice(0, limit).map((m) => m.contact), total: matches.length };
  }

  /** Forget the index so the next search rebuilds it. */
  invalidate(): void {
    this.cache = undefined;
  }

  private async index(): Promise<Contact[]> {
    if (this.cache && this.now() - this.cache.at < TTL_MS) return this.cache.contacts;
    // Concurrent searches share one build.
    this.building ??= this.build()
      .then((contacts) => {
        this.cache = { at: this.now(), contacts };
        return contacts;
      })
      .finally(() => {
        this.building = undefined;
      });
    return this.building;
  }

  private async build(): Promise<Contact[]> {
    const drafts = new Map<string, Draft>();
    const seen = new Set<string>();
    const now = this.now();
    const since = new Date(now - WINDOW_DAYS * DAY_MS);

    for (const { path, sent } of await this.foldersToRead()) {
      try {
        await this.imap.withMailbox(path, async (box) => {
          const uids = (await box.search({ since })).sort((a, b) => b - a);
          for (let i = 0; i < Math.min(uids.length, MAX_MESSAGES_PER_FOLDER); i += BATCH) {
            const batch = uids.slice(i, Math.min(i + BATCH, MAX_MESSAGES_PER_FOLDER));
            for (const s of await box.fetchSummaries(batch)) {
              // All Mail repeats Sent and Inbox: count each message once.
              const id = s.envelope?.messageId ?? `${path}#${s.uid}`;
              if (seen.has(id)) continue;
              seen.add(id);
              this.addMessage(drafts, s, sent, now);
            }
          }
        });
      } catch (err) {
        // A folder we cannot read just contributes nothing.
        logger.warn(
          { path, err: err instanceof Error ? err.message : String(err) },
          "Contact scan skipped a folder",
        );
      }
    }
    return [...drafts.values()].map((d) => this.finish(d)).sort(byScore);
  }

  /** Sent first, then All Mail (which holds the Inbox too), or the Inbox when there is no All Mail. */
  private async foldersToRead(): Promise<{ path: string; sent: boolean }[]> {
    const out: { path: string; sent: boolean }[] = [];
    // Servers without special-use flags: fall back to the usual folder name.
    const sent =
      (await this.folders.pathForRole("\\Sent")) ??
      (await this.folders.listFolders()).find(
        (f) => f.kind === "system" && f.path.toLowerCase() === "sent",
      )?.path;
    if (sent) out.push({ path: sent, sent: true });
    const all = await this.folders.pathForRole("\\All");
    out.push({ path: all ?? "INBOX", sent: false });
    return out;
  }

  private addMessage(
    drafts: Map<string, Draft>,
    s: RawSummary,
    inSent: boolean,
    now: number,
  ): void {
    const env = s.envelope;
    if (!env) return;
    const dateRaw = env.date ?? s.internalDate;
    const when = dateRaw ? new Date(dateRaw).getTime() : now;
    const at = Number.isFinite(when) ? Math.min(when, now) : now;
    const decay = Math.pow(0.5, (now - at) / DAY_MS / HALF_LIFE_DAYS);
    const fromSelf = (env.from ?? []).some(
      (a) => a.address && this.self.has(a.address.toLowerCase()),
    );
    const mine = inSent || fromSelf;

    const touch = (a: { name?: string; address?: string }, weight: number, sentTo: boolean) => {
      const address = a.address?.trim().toLowerCase();
      if (!address || !address.includes("@") || this.self.has(address)) return;
      const d = drafts.get(address) ?? {
        address,
        names: new Map(),
        sentCount: 0,
        receivedCount: 0,
        lastMs: 0,
        score: 0,
      };
      const name = cleanName(a.name, address);
      if (name) {
        const n = d.names.get(name) ?? { count: 0, lastMs: 0 };
        n.count += 1;
        n.lastMs = Math.max(n.lastMs, at);
        d.names.set(name, n);
      }
      if (sentTo) d.sentCount += 1;
      else d.receivedCount += 1;
      d.lastMs = Math.max(d.lastMs, at);
      d.score += weight * decay;
      drafts.set(address, d);
    };

    if (mine) {
      for (const a of env.to ?? []) touch(a, WEIGHT.to, true);
      for (const a of env.cc ?? []) touch(a, WEIGHT.cc, true);
    } else {
      for (const a of env.from ?? []) touch(a, WEIGHT.from, false);
      for (const a of [...(env.to ?? []), ...(env.cc ?? [])])
        touch(a, WEIGHT.otherRecipient, false);
    }
  }

  private finish(d: Draft): Contact {
    const automated = AUTOMATED.test(d.address);
    return {
      name: bestName(d),
      address: d.address,
      sentCount: d.sentCount,
      receivedCount: d.receivedCount,
      lastContact: d.lastMs ? new Date(d.lastMs) : undefined,
      // Automated senders only surface when the query names them.
      score: automated ? d.score * 0.01 : d.score,
      automated,
    };
  }
}

const byScore = (a: Contact, b: Contact) => b.score - a.score || a.address.localeCompare(b.address);

/** Drops names that are just the address or a quoted placeholder. */
function cleanName(name: string | undefined, address: string): string | undefined {
  const n = name
    ?.replace(/\s+/g, " ")
    .replace(/^["'\s]+|["'\s]+$/g, "")
    .trim();
  if (!n || n.includes("@") || n.toLowerCase() === address) return undefined;
  return n;
}

/**
 * The best display name for an address: one with several words beats one word, then the one
 * used most often, then the more complete (longer) one, then the most recent.
 */
function bestName(d: Draft): string | undefined {
  const rank = (name: string, n: { count: number; lastMs: number }) =>
    [name.includes(" ") ? 1 : 0, n.count, name.length, n.lastMs] as const;
  let best: { name: string; key: readonly number[] } | undefined;
  for (const [name, n] of d.names) {
    const key = rank(name, n);
    if (!best || compare(key, best.key) > 0) best = { name, key };
  }
  return best?.name;
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
  }
  return 0;
}

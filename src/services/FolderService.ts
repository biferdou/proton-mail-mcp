import type { ImapAdapter, RawMailbox } from "../adapters/imap.js";

export type FolderKind = "system" | "folder" | "label";

export interface Folder {
  /** Full IMAP path. Pass this to other tools. */
  path: string;
  /** Name shown in Proton, without the Folders/ or Labels/ prefix. */
  name: string;
  kind: FolderKind;
  /** IMAP special-use role, e.g. \Inbox, \Sent, \Trash. */
  role?: string;
  total?: number;
  unread?: number;
}

/**
 * Proton Mail Bridge shows custom folders under "Folders/" and labels under "Labels/".
 * Everything else (Inbox, Sent, Drafts, Archive, Spam, Trash, All Mail, Starred) is a system folder.
 */
export function toFolder(box: RawMailbox): Folder | undefined {
  // The bare "Folders" and "Labels" parents are containers, not real mailboxes.
  if (box.flags.includes("\\Noselect")) return undefined;

  const parts = box.path.split(box.delimiter || "/");
  const root = parts[0];
  let kind: FolderKind = "system";
  let name = box.path;
  if ((root === "Folders" || root === "Labels") && parts.length > 1) {
    kind = root === "Folders" ? "folder" : "label";
    name = parts.slice(1).join("/");
  }

  return {
    path: box.path,
    name,
    kind,
    role: box.specialUse,
    total: box.messages,
    unread: box.unseen,
  };
}

const SYSTEM_ORDER = [
  "\\Inbox",
  "\\Drafts",
  "\\Sent",
  "\\Flagged",
  "\\Archive",
  "\\Junk",
  "\\Trash",
  "\\All",
];

export class FolderService {
  constructor(private readonly imap: ImapAdapter) {}

  async listFolders(): Promise<Folder[]> {
    const boxes = await this.imap.listMailboxes();
    const folders = boxes.map(toFolder).filter((f): f is Folder => f !== undefined);
    const kindRank: Record<FolderKind, number> = { system: 0, folder: 1, label: 2 };
    const sysRank = (f: Folder) => {
      const i = f.role ? SYSTEM_ORDER.indexOf(f.role) : -1;
      return i === -1 ? SYSTEM_ORDER.length : i;
    };
    return folders.sort(
      (a, b) =>
        kindRank[a.kind] - kindRank[b.kind] ||
        (a.kind === "system" ? sysRank(a) - sysRank(b) : 0) ||
        a.name.localeCompare(b.name),
    );
  }
}

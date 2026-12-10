import { describe, expect, it } from "vitest";
import type { ImapAdapter, RawMailbox } from "../../src/adapters/imap.js";
import { FolderService, toFolder } from "../../src/services/FolderService.js";
import { formatFolders } from "../../src/tools/folders.js";

const box = (path: string, extra: Partial<RawMailbox> = {}): RawMailbox => ({
  path,
  name: path.split("/").pop() ?? path,
  delimiter: "/",
  flags: [],
  ...extra,
});

// Mailboxes in the shape Proton Mail Bridge reports them.
const bridgeMailboxes: RawMailbox[] = [
  box("Trash", { specialUse: "\\Trash", messages: 3, unseen: 0 }),
  box("INBOX", { specialUse: "\\Inbox", messages: 120, unseen: 4 }),
  box("Folders", { flags: ["\\Noselect"] }),
  box("Folders/Work/Clients", { messages: 10, unseen: 1 }),
  box("Labels", { flags: ["\\Noselect"] }),
  box("Labels/Invoices", { messages: 7, unseen: 0 }),
  box("Sent", { specialUse: "\\Sent", messages: 50, unseen: 0 }),
];

class FakeImap implements ImapAdapter {
  async listMailboxes() {
    return bridgeMailboxes;
  }
  async withMailbox<T>(): Promise<T> {
    throw new Error("not used");
  }
  async createMailbox() {
    return { created: true };
  }
  async append() {
    return {};
  }
  async close() {}
}

describe("toFolder", () => {
  it("strips the Folders/ prefix and keeps nesting", () => {
    expect(toFolder(box("Folders/Work/Clients"))).toMatchObject({
      kind: "folder",
      name: "Work/Clients",
      path: "Folders/Work/Clients",
    });
  });

  it("recognises labels", () => {
    expect(toFolder(box("Labels/Invoices"))?.kind).toBe("label");
  });

  it("skips container mailboxes", () => {
    expect(toFolder(box("Labels", { flags: ["\\Noselect"] }))).toBeUndefined();
  });
});

describe("FolderService.listFolders", () => {
  it("orders system folders by role, then folders, then labels", async () => {
    const folders = await new FolderService(new FakeImap()).listFolders();
    expect(folders.map((f) => f.path)).toEqual([
      "INBOX",
      "Sent",
      "Trash",
      "Folders/Work/Clients",
      "Labels/Invoices",
    ]);
  });
});

describe("formatFolders", () => {
  it("groups output and shows counts and paths", async () => {
    const text = formatFolders(await new FolderService(new FakeImap()).listFolders());
    expect(text).toContain("System folders\n- INBOX (4 unread / 120 total)  [path: INBOX]");
    expect(text).toContain("Folders\n- Work/Clients (1 unread / 10 total)");
    expect(text).toContain("Labels\n- Invoices (0 unread / 7 total)");
  });

  it("handles an empty mailbox list", () => {
    expect(formatFolders([])).toBe("No folders found.");
  });
});

describe("FolderService cache", () => {
  it("does not cache a list that was fetched before invalidate()", async () => {
    let release: (boxes: RawMailbox[]) => void = () => undefined;
    let calls = 0;
    const imap = {
      listMailboxes: () => {
        calls++;
        if (calls === 1) return new Promise<RawMailbox[]>((r) => (release = r));
        return Promise.resolve([box("INBOX"), box("Labels/Clients")]);
      },
    } as unknown as ImapAdapter;
    const folders = new FolderService(imap);

    const stale = folders.listFolders();
    folders.invalidate(); // a label was created while the first list was in flight
    release([box("INBOX")]);
    await stale;

    expect(await folders.resolve("Labels/Clients")).toBe("Labels/Clients");
  });
});

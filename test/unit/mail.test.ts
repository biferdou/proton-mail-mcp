import { describe, expect, it } from "vitest";
import type { ImapAdapter, RawMailbox } from "../../src/adapters/imap.js";
import { FolderService } from "../../src/services/FolderService.js";
import {
  buildSearchQuery,
  hasAttachments,
  safeFilename,
  threadQuery,
} from "../../src/services/MailService.js";
import { formatSearchResult } from "../../src/tools/mail-read.js";

describe("buildSearchQuery", () => {
  it("lists everything when there are no filters", () => {
    expect(buildSearchQuery({})).toEqual({ all: true });
  });

  it("maps filters to IMAP search keys", () => {
    const since = new Date("2026-12-01");
    expect(
      buildSearchQuery({ from: "bob", unread: true, flagged: false, since, subject: "x" }),
    ).toEqual({ from: "bob", seen: false, flagged: false, since, subject: "x" });
    expect(buildSearchQuery({ unread: false })).toEqual({ seen: true });
  });
});

describe("threadQuery", () => {
  it("matches the id itself and replies that reference it", () => {
    expect(threadQuery(["a@b"])).toEqual({
      or: [
        { header: { "message-id": "a@b" } },
        { header: { references: "a@b" } },
        { header: { "in-reply-to": "a@b" } },
      ],
    });
  });
});

describe("hasAttachments", () => {
  it("counts attachments but not inline images or plain bodies", () => {
    expect(hasAttachments({ type: "text/plain" })).toBe(false);
    expect(
      hasAttachments({
        type: "multipart/mixed",
        childNodes: [
          { type: "text/plain" },
          { type: "application/pdf", disposition: "attachment" },
        ],
      }),
    ).toBe(true);
    expect(
      hasAttachments({
        type: "multipart/related",
        childNodes: [
          { type: "text/html" },
          { type: "image/png", disposition: "inline", parameters: { name: "logo.png" } },
        ],
      }),
    ).toBe(false);
    expect(hasAttachments({ type: "application/pdf", parameters: { name: "a.pdf" } })).toBe(true);
  });
});

describe("safeFilename", () => {
  it("removes folders and unsafe characters", () => {
    expect(safeFilename("../../etc/passwd")).toBe("passwd");
    expect(safeFilename("..\\..\\boot.ini")).toBe("boot.ini");
    expect(safeFilename("a:b*c?.txt")).toBe("a_b_c_.txt");
    expect(safeFilename(".hidden")).toBe("hidden");
    expect(safeFilename("")).toBe("attachment");
    expect(safeFilename("x".repeat(300) + ".pdf")).toHaveLength(150);
  });
});

describe("FolderService.resolve", () => {
  const boxes: RawMailbox[] = [
    { path: "INBOX", name: "INBOX", delimiter: "/", flags: [], specialUse: "\\Inbox" },
    { path: "All Mail", name: "All Mail", delimiter: "/", flags: [], specialUse: "\\All" },
    { path: "Sent", name: "Sent", delimiter: "/", flags: [], specialUse: "\\Sent" },
    { path: "Folders/Work", name: "Work", delimiter: "/", flags: [] },
    { path: "Labels/Work", name: "Work", delimiter: "/", flags: [] },
    { path: "Labels/Invoices", name: "Invoices", delimiter: "/", flags: [] },
  ];
  const imap = {
    listMailboxes: async () => boxes,
    withMailbox: async () => {
      throw new Error("not used");
    },
    createMailbox: async () => ({ created: true }),
    append: async () => ({}),
    close: async () => {},
  } as ImapAdapter;
  const folders = new FolderService(imap);

  it("accepts paths, names, roles and 'all'", async () => {
    expect(await folders.resolve(undefined)).toBe("INBOX");
    expect(await folders.resolve("inbox")).toBe("INBOX");
    expect(await folders.resolve("all")).toBe("All Mail");
    expect(await folders.resolve("invoices")).toBe("Labels/Invoices");
    expect(await folders.resolve("Folders/Work")).toBe("Folders/Work");
  });

  it("asks for the full path when a name is ambiguous", async () => {
    await expect(folders.resolve("work")).rejects.toThrow(/more than one folder/);
    await expect(folders.resolve("nope")).rejects.toThrow(/no folder called/);
  });
});

describe("formatSearchResult", () => {
  it("says when nothing matched", () => {
    expect(formatSearchResult({ folder: "INBOX", total: 0, offset: 0, messages: [] })).toBe(
      "No messages in INBOX match this search.",
    );
  });
});

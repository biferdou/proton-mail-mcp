import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttachmentPolicy,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  isInside,
} from "../../src/safety/attachments.js";

let root: string;
let allowed: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pmm-att-"));
  allowed = join(root, "allowed");
  outside = join(root, "outside");
  await mkdir(allowed);
  await mkdir(outside);
  await writeFile(join(allowed, "report.txt"), "hello");
  await writeFile(join(outside, "secret.txt"), "secret");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Symlinks need privileges on Windows; skip those cases there rather than fail. */
async function tryLink(target: string, path: string, type?: "dir" | "file"): Promise<boolean> {
  try {
    await symlink(target, path, type);
    return true;
  } catch {
    return false;
  }
}

describe("AttachmentPolicy", () => {
  it("loads a file inside an allowed folder", async () => {
    const [file] = await new AttachmentPolicy([allowed]).load([join(allowed, "report.txt")]);
    expect(file!.filename).toBe("report.txt");
    expect(file!.content.toString()).toBe("hello");
  });

  it("refuses a file outside the allowed folders", async () => {
    await expect(
      new AttachmentPolicy([allowed]).load([join(outside, "secret.txt")]),
    ).rejects.toThrow(/outside the folders/);
  });

  it("refuses .. traversal out of an allowed folder", async () => {
    const sneaky = join(allowed, "..", "outside", "secret.txt");
    await expect(new AttachmentPolicy([allowed]).load([sneaky])).rejects.toThrow(/outside/);
  });

  it("is not fooled by a sibling folder with the same prefix", async () => {
    const sibling = join(root, "allowed-evil");
    await mkdir(sibling);
    await writeFile(join(sibling, "x.txt"), "x");
    await expect(new AttachmentPolicy([allowed]).load([join(sibling, "x.txt")])).rejects.toThrow(
      /outside/,
    );
  });

  it("accepts files whose names start with two dots", async () => {
    await writeFile(join(allowed, "..notes"), "n");
    const [f] = await new AttachmentPolicy([allowed]).load([join(allowed, "..notes")]);
    expect(f!.content.toString()).toBe("n");
  });

  it("refuses a symlink inside the folder that points outside", async () => {
    if (!(await tryLink(join(outside, "secret.txt"), join(allowed, "link.txt"), "file"))) return;
    await expect(new AttachmentPolicy([allowed]).load([join(allowed, "link.txt")])).rejects.toThrow(
      /outside/,
    );
  });

  it("refuses a symlinked folder that points outside", async () => {
    if (!(await tryLink(outside, join(allowed, "dirlink"), "dir"))) return;
    await expect(
      new AttachmentPolicy([allowed]).load([join(allowed, "dirlink", "secret.txt")]),
    ).rejects.toThrow(/outside/);
  });

  it("allows a symlink that stays inside", async () => {
    if (!(await tryLink(join(allowed, "report.txt"), join(allowed, "alias.txt"), "file"))) return;
    const [f] = await new AttachmentPolicy([allowed]).load([join(allowed, "alias.txt")]);
    expect(f!.content.toString()).toBe("hello");
  });

  it("works when the allowed folder is itself reached through a symlink", async () => {
    const alias = join(root, "alias-dir");
    if (!(await tryLink(allowed, alias, "dir"))) return;
    const [f] = await new AttachmentPolicy([alias]).load([join(allowed, "report.txt")]);
    expect(f!.filename).toBe("report.txt");
  });

  it("refuses directories", async () => {
    await mkdir(join(allowed, "sub"));
    await expect(new AttachmentPolicy([allowed]).load([join(allowed, "sub")])).rejects.toThrow(
      /not a regular file/,
    );
  });

  it("refuses files over the size cap and too many files", async () => {
    await writeFile(join(allowed, "big.bin"), Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
    await expect(new AttachmentPolicy([allowed]).load([join(allowed, "big.bin")])).rejects.toThrow(
      /over the 10 MB limit/,
    );
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, () => join(allowed, "report.txt"));
    await expect(new AttachmentPolicy([allowed]).load(many)).rejects.toThrow(/At most 10/);
  });

  it("refuses when the total is too large", async () => {
    const chunk = Buffer.alloc(MAX_ATTACHMENT_BYTES - 1);
    await writeFile(join(allowed, "a.bin"), chunk);
    await writeFile(join(allowed, "b.bin"), chunk);
    await expect(
      new AttachmentPolicy([allowed]).load([join(allowed, "a.bin"), join(allowed, "b.bin")]),
    ).rejects.toThrow(/together/);
  });

  it("refuses relative paths, missing files and NUL bytes", async () => {
    const policy = new AttachmentPolicy([allowed]);
    await expect(policy.load(["report.txt"])).rejects.toThrow(/not an absolute path/);
    await expect(policy.load([join(allowed, "nope.txt")])).rejects.toThrow(/does not exist/);
    await expect(policy.load([join(allowed, "report.txt\0.png")])).rejects.toThrow(/not valid/);
  });

  it("ignores a configured folder that does not exist", async () => {
    await expect(
      new AttachmentPolicy([join(root, "missing")]).load([join(allowed, "report.txt")]),
    ).rejects.toThrow(/outside/);
  });

  it("never attaches files from a denied folder, even inside an allowed one", async () => {
    const data = join(allowed, "data");
    await mkdir(data);
    await writeFile(join(data, "send-log.jsonl"), "{}");
    await expect(
      new AttachmentPolicy([allowed], [data]).load([join(data, "send-log.jsonl")]),
    ).rejects.toThrow(/private data folder/);
  });
});

describe("isInside", () => {
  it("compares whole path segments", () => {
    expect(isInside(join("/", "a", "b"), join("/", "a", "b", "c"))).toBe(true);
    expect(isInside(join("/", "a", "b"), join("/", "a", "b"))).toBe(true);
    expect(isInside(join("/", "a", "b"), join("/", "a", "bc"))).toBe(false);
    expect(isInside(join("/", "a", "b"), join("/", "a"))).toBe(false);
  });
});

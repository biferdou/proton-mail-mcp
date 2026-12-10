import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import { UserFacingError } from "../util/errors.js";
import { safeFilename } from "../util/filenames.js";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

export interface LoadedAttachment {
  filename: string;
  content: Buffer;
}

const comparable = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** True when child is dir itself or inside it. Both must already be real paths. */
export function isInside(dir: string, child: string): boolean {
  const rel = relative(comparable(dir), comparable(child));
  return rel === "" || (rel.split(/[\\/]/)[0] !== ".." && !isAbsolute(rel));
}

/**
 * Decides which local files may be attached to outgoing mail. An email could trick the
 * model into attaching something like ~/.ssh/id_rsa and sending it out, so a file is
 * only attachable when its real path (symlinks resolved) is inside an allowed folder,
 * it is a regular file, and it is small enough.
 */
export class AttachmentPolicy {
  constructor(
    private readonly allowedDirs: string[],
    /** Folders that are never attachable, even when inside an allowed one (our own state files). */
    private readonly deniedDirs: string[] = [],
  ) {}

  async load(paths: string[]): Promise<LoadedAttachment[]> {
    if (paths.length > MAX_ATTACHMENTS) {
      throw new UserFacingError(`At most ${MAX_ATTACHMENTS} attachments are allowed per message.`);
    }
    const out: LoadedAttachment[] = [];
    let total = 0;
    for (const path of paths) {
      const file = await this.loadOne(path);
      total += file.content.length;
      if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new UserFacingError(
          `The attachments together are larger than ${mb(MAX_TOTAL_ATTACHMENT_BYTES)}.`,
          "Attach fewer or smaller files.",
        );
      }
      out.push(file);
    }
    return out;
  }

  private async loadOne(path: string): Promise<LoadedAttachment> {
    if (path.includes("\0")) throw new UserFacingError("An attachment path is not valid.");
    if (!isAbsolute(path)) {
      throw new UserFacingError(
        `"${path.slice(0, 120)}" is not an absolute path.`,
        `Give the full path of a file inside ${this.describeDirs()}.`,
      );
    }
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      throw new UserFacingError(
        `Cannot attach ${path}: the file does not exist or cannot be read.`,
        `Give the full path of a file inside ${this.describeDirs()}.`,
      );
    }
    const dirs = await this.realDirs(this.allowedDirs);
    if (!dirs.some((d) => isInside(d, real))) {
      throw new UserFacingError(
        `Cannot attach ${path}: it is outside the folders Claude may attach files from.`,
        `Attachments can only come from ${this.describeDirs()}. Move or copy the file there, or add its folder to PROTON_MCP_ATTACH_DIRS.`,
      );
    }
    const denied = await this.realDirs(this.deniedDirs);
    if (denied.some((d) => isInside(d, real))) {
      throw new UserFacingError(
        `Cannot attach ${path}: it is in this server's private data folder.`,
      );
    }

    let handle;
    try {
      handle = await open(real, "r");
    } catch {
      throw new UserFacingError(`Cannot attach ${path}: the file cannot be read.`);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new UserFacingError(`Cannot attach ${path}: it is not a regular file.`);
      }
      if (info.size > MAX_ATTACHMENT_BYTES) {
        throw new UserFacingError(
          `Cannot attach ${path}: it is ${mb(info.size)}, over the ${mb(MAX_ATTACHMENT_BYTES)} limit per file.`,
        );
      }
      const content = await handle.readFile();
      return { filename: safeFilename(basename(real)), content };
    } finally {
      await handle.close();
    }
  }

  private async realDirs(dirs: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const d of dirs) {
      try {
        out.push(await realpath(d));
      } catch {
        // A folder that does not exist cannot contain the file.
      }
    }
    return out;
  }

  private describeDirs(): string {
    return this.allowedDirs.join(", ") || "an allowed folder";
  }
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 1024 * 1024 ? 2 : 0)} MB`;

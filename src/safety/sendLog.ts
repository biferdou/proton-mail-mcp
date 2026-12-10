import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { UserFacingError } from "../util/errors.js";

export interface SendLogEntry {
  at: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  messageId: string;
}

/**
 * Append-only record of what was sent, one JSON object per line. It never holds message
 * bodies, attachments or credentials. The file and its folder are private to the user.
 */
export class SendLog {
  constructor(readonly path: string) {}

  /** Creates the file with private permissions. Called before sending, so a send is never unlogged. */
  async prepare(): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await appendFile(this.path, "", { mode: 0o600 });
      if (process.platform !== "win32") await chmod(this.path, 0o600);
    } catch (err) {
      throw new UserFacingError(
        `Not sent: the send log at ${this.path} cannot be written.`,
        `Sending needs a writable log so every sent message is recorded. (${(err as Error).message})`,
      );
    }
  }

  async append(entry: SendLogEntry): Promise<void> {
    const line = JSON.stringify({ ...entry, subject: entry.subject.slice(0, 200) }) + "\n";
    await appendFile(this.path, line, { mode: 0o600 });
  }

  /** How many messages were sent at or after the given time. */
  async countSince(since: Date): Promise<number> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    let n = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const at = Date.parse((JSON.parse(line) as { at?: string }).at ?? "");
        if (at >= since.getTime()) n++;
      } catch {
        // A damaged line does not stop the count.
      }
    }
    return n;
  }
}

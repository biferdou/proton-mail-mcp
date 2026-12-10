import { extname, posix } from "node:path";

/** Keeps a file name safe to write: no folders, no control characters, sane length. */
export function safeFilename(name: string): string {
  // posix.basename on every OS: on Windows, basename("a:b") would treat "a:" as a drive.
  const cleaned = posix
    .basename(name.replace(/\\/g, "/"))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) return "attachment";
  if (cleaned.length <= 150) return cleaned;
  const ext = extname(cleaned).slice(0, 15);
  return cleaned.slice(0, 150 - ext.length) + ext;
}

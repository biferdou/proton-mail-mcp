import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { parseFeedUrl } from "./adapters/calendarFeed.js";
import { parseAllowlist, parseMailbox } from "./safety/addresses.js";
import { UserFacingError } from "./util/errors.js";

/**
 * Claude Desktop extensions fill env values from the install form. An optional
 * field left blank can arrive empty or as the raw "${user_config.x}" template,
 * so both count as unset.
 */
const isUnset = (v: unknown) =>
  v === undefined || (typeof v === "string" && (v.trim() === "" || /^\$\{[^}]+\}$/.test(v.trim())));
const unsetToUndefined = (v: unknown) => (isUnset(v) ? undefined : v);

const port = z.preprocess(unsetToUndefined, z.coerce.number().int().min(1).max(65535).optional());
const optionalString = z.preprocess(
  unsetToUndefined,
  z
    .string()
    .optional()
    .transform((v) => v?.trim()),
);

const required = z.preprocess(
  unsetToUndefined,
  z.string({ error: "is required" }).min(1, "is required"),
);

const flag = (name: string) =>
  z.preprocess(
    unsetToUndefined,
    z
      .string()
      .optional()
      .transform((v, ctx) => {
        if (v === undefined) return false;
        const t = v.trim().toLowerCase();
        if (["true", "1", "yes", "on"].includes(t)) return true;
        if (["false", "0", "no", "off"].includes(t)) return false;
        ctx.addIssue({ code: "custom", message: `${name} must be true or false` });
        return z.NEVER;
      }),
  );

const EnvSchema = z.object({
  PROTON_BRIDGE_HOST: optionalString,
  PROTON_BRIDGE_IMAP_PORT: port,
  PROTON_BRIDGE_SMTP_PORT: port,
  PROTON_BRIDGE_USERNAME: required,
  PROTON_BRIDGE_PASSWORD: required,
  PROTON_BRIDGE_CERT_PATH: optionalString,
  PROTON_MCP_DATA_DIR: optionalString,
  PROTON_MCP_DOWNLOAD_DIR: optionalString,
  PROTON_MCP_ALLOW_SEND: flag("PROTON_MCP_ALLOW_SEND"),
  PROTON_MCP_SEND_ALLOWLIST: optionalString,
  PROTON_MCP_FROM_ADDRESS: optionalString,
  PROTON_MCP_MAX_SENDS_PER_HOUR: z.preprocess(
    unsetToUndefined,
    z.coerce.number().int().min(1).max(1000).optional(),
  ),
  PROTON_MCP_ATTACH_DIRS: optionalString,
  PROTON_MCP_CALENDAR_URLS: optionalString,
});

export interface Config {
  bridge: {
    host: string;
    imapPort: number;
    smtpPort: number;
    username: string;
    password: string;
    /** PEM contents of Bridge's exported certificate, if configured. */
    ca?: string;
    /** Where Bridge's certificate is saved when trusted on first use (no ca configured). */
    certPinPath: string;
  };
  /** Folder where get_attachment saves files. Nothing is written anywhere else. */
  downloadDir: string;
  /** Small state files: the pinned Bridge certificate and the send log. */
  dataDir: string;
  send: {
    /** Sending is off unless this is true. Drafts work either way. */
    allow: boolean;
    /** Addresses and domains that may receive mail. Empty means no restriction. */
    allowlist: string[];
    maxPerHour: number;
    /** The only address mail is sent from: PROTON_MCP_FROM_ADDRESS, else the Bridge username. */
    fromAddress: string | undefined;
    logPath: string;
  };
  /** Folders outgoing attachments may be read from (real paths, symlinks resolved later). */
  attachDirs: string[];
  /** Calendar share links (https only) read by list_calendar_events, besides invites in mail. */
  calendarUrls: string[];
}

/** Per-user folder for small state files, following each OS's convention. */
export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32")
    return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "proton-mail-mcp");
  if (platform === "darwin") return join(home, "Library", "Application Support", "proton-mail-mcp");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "proton-mail-mcp");
}

/** Reads and validates configuration from environment variables. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
  isDirectory: (path: string) => boolean = (p) =>
    statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false,
): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `- ${i.path.join(".")} ${i.message}`)
      .join("\n");
    throw new UserFacingError(
      `Proton Mail MCP is not configured correctly:\n${problems}`,
      "In Claude Desktop, open Settings > Extensions > Proton Mail (via Bridge) and fill in the missing fields. If you set the server up by hand, see .env.example in the repository.",
    );
  }
  const v = parsed.data;

  let ca: string | undefined;
  if (v.PROTON_BRIDGE_CERT_PATH) {
    try {
      ca = readFile(v.PROTON_BRIDGE_CERT_PATH);
    } catch {
      throw new UserFacingError(
        `Could not read the Bridge certificate at ${v.PROTON_BRIDGE_CERT_PATH}.`,
        "Check that PROTON_BRIDGE_CERT_PATH points to the cert.pem file exported from Proton Mail Bridge.",
      );
    }
  }

  const host = v.PROTON_BRIDGE_HOST ?? "127.0.0.1";
  if (!isLoopback(host)) {
    throw new UserFacingError(
      `PROTON_BRIDGE_HOST is "${host}", but this server only connects to Bridge on this computer.`,
      "Use 127.0.0.1 or localhost.",
    );
  }

  const dataDir = v.PROTON_MCP_DATA_DIR ?? defaultDataDir(env);
  // Resolved, so a relative path set by hand keeps working and is safe to compare against.
  const downloadDir = resolve(v.PROTON_MCP_DOWNLOAD_DIR ?? join(homedir(), "Downloads"));

  const fromCandidate = v.PROTON_MCP_FROM_ADDRESS ?? v.PROTON_BRIDGE_USERNAME;
  let fromAddress: string | undefined;
  try {
    fromAddress = parseMailbox(fromCandidate, "From").address;
  } catch {
    if (v.PROTON_MCP_FROM_ADDRESS) {
      throw new UserFacingError(
        `PROTON_MCP_FROM_ADDRESS "${v.PROTON_MCP_FROM_ADDRESS}" is not a valid email address.`,
        "Use a plain address such as you@proton.me, or leave it empty to send from the Bridge username.",
      );
    }
    // The username is not an address; drafts and sending then explain what to set.
  }

  // Claude Desktop's folder picker sends one path, which may itself contain the
  // delimiter (":" is legal in POSIX names). An existing folder is taken whole.
  const attachSetting = v.PROTON_MCP_ATTACH_DIRS;
  const attachDirs = !attachSetting
    ? [downloadDir]
    : isAbsolute(attachSetting) && isDirectory(attachSetting)
      ? [attachSetting]
      : attachSetting
          .split(delimiter)
          .map((d) => d.trim())
          .filter(Boolean);
  for (const dir of attachDirs) {
    if (!isAbsolute(dir)) {
      throw new UserFacingError(
        `PROTON_MCP_ATTACH_DIRS contains "${dir}", which is not an absolute path.`,
        `Use full paths separated by "${delimiter}".`,
      );
    }
  }

  const calendarUrls = (v.PROTON_MCP_CALENDAR_URLS ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((u) => parseFeedUrl(u).href);

  return {
    bridge: {
      host,
      imapPort: v.PROTON_BRIDGE_IMAP_PORT ?? 1143,
      smtpPort: v.PROTON_BRIDGE_SMTP_PORT ?? 1025,
      username: v.PROTON_BRIDGE_USERNAME,
      password: v.PROTON_BRIDGE_PASSWORD,
      ca,
      certPinPath: join(dataDir, "bridge-cert.pem"),
    },
    downloadDir,
    dataDir,
    send: {
      allow: v.PROTON_MCP_ALLOW_SEND,
      allowlist: parseAllowlist(v.PROTON_MCP_SEND_ALLOWLIST),
      maxPerHour: v.PROTON_MCP_MAX_SENDS_PER_HOUR ?? 10,
      fromAddress,
      logPath: join(dataDir, "send-log.jsonl"),
    },
    attachDirs: attachDirs.map((d) => resolve(d)),
    calendarUrls,
  };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

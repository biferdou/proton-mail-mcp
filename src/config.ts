import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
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

const EnvSchema = z.object({
  PROTON_BRIDGE_HOST: optionalString,
  PROTON_BRIDGE_IMAP_PORT: port,
  PROTON_BRIDGE_SMTP_PORT: port,
  PROTON_BRIDGE_USERNAME: required,
  PROTON_BRIDGE_PASSWORD: required,
  PROTON_BRIDGE_CERT_PATH: optionalString,
  PROTON_MCP_DATA_DIR: optionalString,
  PROTON_MCP_DOWNLOAD_DIR: optionalString,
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
): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `- ${i.path.join(".")} ${i.message}`)
      .join("\n");
    throw new UserFacingError(
      `Proton Mail MCP is not configured correctly:\n${problems}`,
      "In Claude Desktop, open Settings > Extensions > Proton Mail and fill in the missing fields. If you set the server up by hand, see .env.example in the repository.",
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

  return {
    bridge: {
      host,
      imapPort: v.PROTON_BRIDGE_IMAP_PORT ?? 1143,
      smtpPort: v.PROTON_BRIDGE_SMTP_PORT ?? 1025,
      username: v.PROTON_BRIDGE_USERNAME,
      password: v.PROTON_BRIDGE_PASSWORD,
      ca,
      certPinPath: join(v.PROTON_MCP_DATA_DIR ?? defaultDataDir(env), "bridge-cert.pem"),
    },
    downloadDir: v.PROTON_MCP_DOWNLOAD_DIR ?? join(homedir(), "Downloads"),
  };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

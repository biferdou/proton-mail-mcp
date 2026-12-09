import { readFileSync } from "node:fs";
import { z } from "zod";
import { UserFacingError } from "./util/errors.js";

const port = z.coerce.number().int().min(1).max(65535);
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const EnvSchema = z.object({
  PROTON_BRIDGE_HOST: z.string().default("127.0.0.1"),
  PROTON_BRIDGE_IMAP_PORT: port.default(1143),
  PROTON_BRIDGE_SMTP_PORT: port.default(1025),
  PROTON_BRIDGE_USERNAME: z.string({ error: "is required" }).min(1, "is required"),
  PROTON_BRIDGE_PASSWORD: z.string({ error: "is required" }).min(1, "is required"),
  PROTON_BRIDGE_CERT_PATH: optionalString,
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
  };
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
      "Set these in the server's env settings in Claude Desktop. See .env.example in the repository for every option.",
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

  const host = v.PROTON_BRIDGE_HOST;
  if (!isLoopback(host)) {
    throw new UserFacingError(
      `PROTON_BRIDGE_HOST is "${host}", but this server only connects to Bridge on this computer.`,
      "Use 127.0.0.1 or localhost.",
    );
  }

  return {
    bridge: {
      host,
      imapPort: v.PROTON_BRIDGE_IMAP_PORT,
      smtpPort: v.PROTON_BRIDGE_SMTP_PORT,
      username: v.PROTON_BRIDGE_USERNAME,
      password: v.PROTON_BRIDGE_PASSWORD,
      ca,
    },
  };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

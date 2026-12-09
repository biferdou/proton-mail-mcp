import { pino } from "pino";

/**
 * All logs go to stderr (fd 2). stdout carries the MCP protocol, so writing
 * anything else there would corrupt the connection with Claude Desktop.
 */
export const logger = pino(
  {
    level: process.env.PROTON_MCP_LOG_LEVEL ?? "info",
    redact: { paths: ["password", "*.password", "auth.pass"], censor: "[redacted]" },
  },
  pino.destination(2),
);

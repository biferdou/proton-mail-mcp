#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeImapAdapter } from "./adapters/imap.js";
import { BridgeSmtpAdapter } from "./adapters/smtp.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { UserFacingError } from "./util/errors.js";
import { logger } from "./util/logger.js";

async function main(): Promise<void> {
  const config = loadConfig();
  // The IMAP connection opens lazily on the first tool call, so Claude Desktop
  // can start the server even if Bridge isn't running yet.
  const imap = new BridgeImapAdapter(config.bridge);
  const smtp = new BridgeSmtpAdapter(config.bridge);
  const server = createServer(imap, smtp, {
    downloadDir: config.downloadDir,
    dataDir: config.dataDir,
    send: config.send,
    attachDirs: config.attachDirs,
    calendarUrls: config.calendarUrls,
    username: config.bridge.username,
  });

  const shutdown = async () => {
    await imap.close();
    await smtp.close();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  logger.info("proton-mail-mcp is running on stdio");
}

main().catch((err) => {
  if (err instanceof UserFacingError) {
    console.error(err.toText());
  } else {
    logger.fatal({ err }, "Failed to start proton-mail-mcp");
  }
  process.exit(1);
});

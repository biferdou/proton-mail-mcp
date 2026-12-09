import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ImapAdapter } from "./adapters/imap.js";
import { FolderService } from "./services/FolderService.js";
import { registerFolderTools } from "./tools/folders.js";
import { VERSION } from "./version.js";

export function createServer(imap: ImapAdapter): McpServer {
  const server = new McpServer({ name: "proton-mail-mcp", version: VERSION });
  registerFolderTools(server, new FolderService(imap));
  return server;
}

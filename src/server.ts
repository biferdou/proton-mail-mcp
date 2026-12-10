import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ImapAdapter } from "./adapters/imap.js";
import { FolderService } from "./services/FolderService.js";
import { MailService } from "./services/MailService.js";
import { registerFolderTools } from "./tools/folders.js";
import { registerMailReadTools } from "./tools/mail-read.js";
import { VERSION } from "./version.js";

export interface ServerOptions {
  /** Folder where get_attachment may save files. */
  downloadDir: string;
}

export function createServer(imap: ImapAdapter, options: ServerOptions): McpServer {
  const server = new McpServer({ name: "proton-mail-mcp", version: VERSION });
  const folders = new FolderService(imap);
  registerFolderTools(server, folders);
  registerMailReadTools(server, new MailService(imap, folders, options.downloadDir));
  return server;
}

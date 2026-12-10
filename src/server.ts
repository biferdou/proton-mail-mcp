import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ImapAdapter } from "./adapters/imap.js";
import { createFeed, type CalendarFeed } from "./adapters/calendarFeed.js";
import type { SmtpAdapter } from "./adapters/smtp.js";
import type { Config } from "./config.js";
import { AttachmentPolicy } from "./safety/attachments.js";
import { SendGuard } from "./safety/sendGuard.js";
import { SendLog } from "./safety/sendLog.js";
import { CalendarService } from "./services/CalendarService.js";
import { ComposeService } from "./services/ComposeService.js";
import { ContactService } from "./services/ContactService.js";
import { FolderService } from "./services/FolderService.js";
import { MailService } from "./services/MailService.js";
import { OrganizeService } from "./services/OrganizeService.js";
import { SendService } from "./services/SendService.js";
import { registerCalendarTools } from "./tools/calendar.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerFolderTools } from "./tools/folders.js";
import { registerMailReadTools } from "./tools/mail-read.js";
import { registerOrganizeTools } from "./tools/organize.js";
import { registerWriteTools } from "./tools/write.js";
import { VERSION } from "./version.js";

/** The parts of the configuration the server uses. */
export type ServerOptions = Pick<Config, "downloadDir" | "dataDir" | "send" | "attachDirs"> & {
  /** Calendar share links (https). Read only by list_calendar_events. */
  calendarUrls?: string[];
  /** Replaces the feeds built from calendarUrls. For tests. */
  calendarFeeds?: CalendarFeed[];
  /** The Bridge username, also treated as "me" when working out reply recipients. */
  username: string;
};

export function createServer(
  imap: ImapAdapter,
  smtp: SmtpAdapter,
  options: ServerOptions,
): McpServer {
  const server = new McpServer({ name: "proton-mail-mcp", version: VERSION });
  const folders = new FolderService(imap);
  registerFolderTools(server, folders);
  const mail = new MailService(imap, folders, options.downloadDir);
  registerMailReadTools(server, mail);
  registerOrganizeTools(server, new OrganizeService(imap, folders, mail));

  const compose = new ComposeService(
    imap,
    folders,
    mail,
    // Our own state (pinned certificate, send log) is never attachable.
    new AttachmentPolicy(options.attachDirs, [options.dataDir]),
    { fromAddress: options.send.fromAddress, selfAddresses: [options.username] },
  );
  const log = new SendLog(options.send.logPath);
  const guard = new SendGuard(options.send, log);
  registerWriteTools(server, compose, new SendService(mail, compose, smtp, guard, log));

  const selfAddresses = [options.username, options.send.fromAddress].filter((a): a is string =>
    Boolean(a),
  );
  registerContactTools(server, new ContactService(imap, folders, selfAddresses));
  const feeds = options.calendarFeeds ?? (options.calendarUrls ?? []).map((u) => createFeed(u));
  registerCalendarTools(server, new CalendarService(imap, folders, feeds), {
    hasLinks: feeds.length > 0,
  });
  return server;
}

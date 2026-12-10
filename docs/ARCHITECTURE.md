# ARCHITECTURE

How the Proton Mail MCP server (working name: `proton-mail-mcp`) is put together.

## Overview

```
┌────────────────┐  stdio (MCP)  ┌──────────────────────────┐  IMAP :1143  ┌─────────────────────┐   HTTPS   ┌────────────┐
│ Claude Desktop │ ◄───────────► │ proton-mail-mcp (Node)   │ ◄──────────► │ Proton Mail Bridge  │ ◄───────► │ Proton     │
│                │               │  tools / resources       │  SMTP :1025  │ (localhost, E2E     │           │ servers    │
└────────────────┘               │  services / adapters     │ ───────────► │  decryption)        │           └────────────┘
                                 └──────────────────────────┘              └─────────────────────┘
```

Everything runs on the user's machine. The server only talks to `127.0.0.1`, apart from an optional fetch of a calendar share link that the user configures. Mail is decrypted by Bridge, never by this project.

## Layers

```
src/
  index.ts             Entry point: load config, connect, start the stdio server
  server.ts            Registers tools, resources, and prompts with the MCP SDK
  config.ts            Reads env vars and keychain, validates with zod
  tools/               One file per tool group. Thin: validate input, call a service, format output
    mail-read.ts
    mail-write.ts
    labels.ts
    contacts.ts
    calendar.ts
  services/            Business logic, no MCP types in here
    MailService.ts
    LabelService.ts
    ContactService.ts
    CalendarService.ts
  adapters/            The only code that touches the network
    imap.ts            imapflow connection pool, reconnects, folder cache
    smtp.ts            nodemailer transport
    ics.ts             Fetch and parse .ics files and share links
  format/              Turns messages into compact text for Claude (headers, cleaned body, snippets)
  safety/              Send confirmation, rate limits, allow and deny lists
  util/                Logging (stderr), errors, IDs
test/
  unit/                Services with mocked adapters
  integration/         Real IMAP/SMTP against GreenMail in Docker
```

Rule of thumb: tools depend on services, services depend on adapters, and nothing depends on tools. That makes the services testable without MCP and lets the adapter be swapped later (for example, a future official Proton API).

## MCP surface

### Tools

| Tool                             | Does                                                                                   | Side effects        |
| -------------------------------- | -------------------------------------------------------------------------------------- | ------------------- |
| `list_folders`                   | Lists folders and labels with unread counts                                            | None                |
| `search_messages`                | Search by sender, recipient, subject, text, date range, folder, unread, has attachment | None                |
| `get_message`                    | One message: headers, cleaned body, attachment list                                    | None                |
| `get_thread`                     | All messages in a conversation, oldest first                                           | None                |
| `get_attachment`                 | Returns an attachment's text, or saves it to a user-chosen folder                      | Optional file write |
| `mark_messages`                  | Read or unread, starred or not                                                         | Changes flags       |
| `move_messages`                  | Move to a folder, archive, or trash                                                    | Moves mail          |
| `apply_labels` / `remove_labels` | Add or remove Proton labels                                                            | Changes labels      |
| `create_label` / `create_folder` | Make a new label or folder                                                             | Creates             |
| `create_draft`                   | Save a new message or reply to Drafts                                                  | Writes a draft      |
| `send_message`                   | Send a new message, reply, or forward                                                  | **Sends mail**      |
| `search_contacts`                | People you've emailed, built from headers                                              | None                |
| `list_calendar_events`           | Events from `.ics` invites in mail and from configured share links                     | None                |

Each tool sets the MCP annotations (`readOnlyHint`, `destructiveHint`) so Claude Desktop can show the right approval prompts.

### Resources and prompts

- Resource `mailbox://folders` and `mailbox://message/{id}` so Claude can attach mail as context.
- Prompts such as "Summarize my unread mail" and "Draft a reply to this thread".

## Key design decisions

**Message IDs.** IMAP UIDs change when a message moves between folders. Tools return a stable ID made from the folder name, UIDVALIDITY, and UID, plus the `Message-ID` header. That lets the server find the message again after a move.

**Keeping output small.** Bodies are converted from HTML to text, quoted replies and signatures are trimmed, and long bodies are cut with a note on how to get more. Search returns snippets, not full bodies. This keeps Claude's context clear and responses fast.

**Threads.** Threads are built from `References` and `In-Reply-To` headers across Inbox, Sent, and Archive, because IMAP has no Proton conversation ID.

**Sending safety.** `send_message` is marked destructive, so Claude Desktop asks before running it. On top of that, the server has a config flag that defaults to drafts only (`PROTON_MCP_ALLOW_SEND=false`). Users have to turn sending on, and can limit it to an allow list of recipients. Every send is logged locally.

**Contacts.** Bridge has no contacts. The server builds a local index of names and addresses from mail headers, sorted by how recently and how often you've emailed them. It is read-only.

**Calendar.** Bridge has no calendar. The server reads `.ics` attachments in mail (invites and updates), and optional Proton calendar share links the user adds to config. It is read-only. Creating events stays out of scope until Proton offers an official way.

**Connection handling.** One long-lived IMAP connection with automatic reconnect, plus a short-lived one for slow searches so they don't block other calls. If Bridge isn't running, every tool returns a clear message that says how to fix it.

## Security

- Credentials come from the OS keychain, or from env vars set in the Claude Desktop extension settings (marked `sensitive` in the `.mcpb` manifest). They are never logged.
- TLS to Bridge is checked against Bridge's exported certificate. TLS checks are never turned off.
- The server only connects to `127.0.0.1`, plus share link URLs the user configured.
- Email content is untrusted. Message text is wrapped and labeled as external content in tool output so Claude doesn't follow instructions inside an email (prompt injection). The send confirmation is the backstop.
- Attachments are never run, and they are only written to a folder the user picked.

## Configuration

| Variable                    | Default                 | Purpose                                        |
| --------------------------- | ----------------------- | ---------------------------------------------- |
| `PROTON_BRIDGE_HOST`        | `127.0.0.1`             | Bridge host                                    |
| `PROTON_BRIDGE_IMAP_PORT`   | `1143`                  | IMAP port                                      |
| `PROTON_BRIDGE_SMTP_PORT`   | `1025`                  | SMTP port                                      |
| `PROTON_BRIDGE_USERNAME`    | (required)              | Bridge username, usually your address          |
| `PROTON_BRIDGE_PASSWORD`    | (required, or keychain) | The password Bridge generates                  |
| `PROTON_BRIDGE_CERT_PATH`   | (optional)              | Bridge's exported TLS certificate              |
| `PROTON_MCP_DOWNLOAD_DIR`   | `~/Downloads`           | Where `get_attachment` saves files             |
| `PROTON_MCP_ALLOW_SEND`     | `false`                 | Turn on real sending                           |
| `PROTON_MCP_SEND_ALLOWLIST` | (empty)                 | Optional list of allowed recipients or domains |
| `PROTON_MCP_CALENDAR_URLS`  | (empty)                 | Calendar share links to read                   |

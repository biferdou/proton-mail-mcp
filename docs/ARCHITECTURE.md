# ARCHITECTURE

How the Proton Mail MCP server (`proton-mail-mcp`) is put together.

This document describes the code as of v0.4.0: all 15 tools are built (reading, searching, organizing, drafting, sending, and experimental contacts and calendar). Anything marked _planned_ or _not built_ does not exist in the code; [ROADMAP.md](ROADMAP.md) says what is left before 1.0 (mostly things only the owner can do).

## Overview

```
┌────────────────┐  stdio (MCP)  ┌──────────────────────────┐  IMAP :1143  ┌─────────────────────┐   HTTPS   ┌────────────┐
│ Claude Desktop │ ◄───────────► │ proton-mail-mcp (Node)   │ ◄──────────► │ Proton Mail Bridge  │ ◄───────► │ Proton     │
│                │               │  tools                   │  SMTP :1025  │ (localhost, E2E     │           │ servers    │
└────────────────┘               │  services / adapters     │ ───────────► │  decryption)        │           └────────────┘
                                 └──────────────────────────┘              └─────────────────────┘
```

Everything runs on the user's machine. The server only talks to `127.0.0.1` (the one exception is the optional fetch of calendar share links that the user puts in `PROTON_MCP_CALENDAR_URLS`: https only, no credentials, size and time limits). Mail is decrypted by Bridge, never by this project.

## Layers

Source layout:

```
src/
  index.ts             Entry point: load config, build the adapter, start the stdio server
  server.ts            Creates the services and registers the tool groups with the MCP SDK
  config.ts            Reads env vars and validates them with zod
  version.ts           Version constant, kept in step with package.json and manifest.json
  tools/               One file per tool group. Thin: validate input, call a service, format output
    folders.ts         list_folders
    mail-read.ts       search_messages, get_message, get_thread, get_attachment
    write.ts           create_draft, send_message
    organize.ts        mark_messages, move_messages, apply_labels, remove_labels, create_label, create_folder
    result.ts          Turns thrown errors into MCP tool error results
  services/            Business logic, no MCP types in here
    FolderService.ts   Proton's folder model: system folders, Folders/, Labels/, special-use roles
    MailService.ts     Search, reading, threads, attachments, finding a message again after a move
    OrganizeService.ts Flags, moves, labels, new folders and labels, per-message results
    ComposeService.ts  Builds new, reply, reply-all and forward messages (MIME, threading, quoting), saves drafts
    SendService.ts     Sends over SMTP after every safety rule has passed; removes a sent draft
  adapters/            The only code that touches the network
    imap.ts            imapflow connection, lazy connect and reconnect, mailbox sessions (read-only unless a write asks otherwise), APPEND for drafts
    smtp.ts            nodemailer transport over STARTTLS with verified TLS, created on the first send
  safety/              Recipient parsing and allow list, outgoing attachment policy, send guard (switch, allow list, rate limit), send log
  tls/
    bridgeCert.ts      Trusts Bridge's self-signed certificate on first use and pins it
  format/              Turns messages into compact text for Claude
    body.ts            HTML to text, quoted-reply and signature trimming, URL shortening, slicing
    untrusted.ts       Wraps email content in tagged markers
  util/                Logging (stderr), errors, message IDs, safe file names, MIME header helpers
scripts/
  build-mcpb.mjs       Bundles the server with esbuild and packs the .mcpb extension
  smoke-bundle.mjs     Starts the bundle, does the MCP handshake and compares its tools with manifest.json
test/
  unit/                Services and formatters, with hand-written fake adapters
  integration/         The real adapter and services against GreenMail (IMAP) in Docker
```

Contacts and calendar (experimental; part of the layout above, listed separately):

```
src/
  tools/               contacts.ts, calendar.ts
  services/            ContactService.ts, CalendarService.ts, ics.ts (parse and expand .ics)
  adapters/
    calendarFeed.ts    Fetch a configured calendar share link (the only non-loopback network access)
```

Rule of thumb: tools depend on services, services depend on adapters, and nothing depends on tools. That makes the services testable without MCP and lets the adapter be swapped later (for example, a future official Proton API).

Services reach IMAP through a small `ImapAdapter` interface. Work inside one folder goes through `withMailbox(path, fn)`, which opens the folder read-only (or writable with `{ writable: true }`, used only by the organize tools) and passes `fn` a session with `search`, `fetchSummaries`, `fetchDates`, `fetchSource` and `fetchPart` (one decoded MIME part), plus the write operations `addFlags`, `removeFlags`, `copyTo`, `moveTo` and `expunge`. Writes other than `copyTo` throw on a read-only session. Unit tests implement this interface with a fake.

## MCP surface

### Tools

| Tool                             | Does                                                                                   | Side effects        | Status |
| -------------------------------- | -------------------------------------------------------------------------------------- | ------------------- | ------ |
| `list_folders`                   | Lists folders and labels with unread and total counts                                  | None                | Built  |
| `search_messages`                | Search by sender, recipient, subject, text, date range, folder, unread, has attachment | None                | Built  |
| `get_message`                    | One message: headers, cleaned body, attachment list                                    | None                | Built  |
| `get_thread`                     | All messages in a conversation, oldest first                                           | None                | Built  |
| `get_attachment`                 | Returns an attachment's text or image, or saves it to the download folder              | Optional file write | Built  |
| `mark_messages`                  | Read or unread, starred or not                                                         | Changes flags       | Built  |
| `move_messages`                  | Move to a folder, archive, or trash                                                    | Moves mail          | Built  |
| `apply_labels` / `remove_labels` | Add or remove Proton labels                                                            | Changes labels      | Built  |
| `create_label` / `create_folder` | Make a new label or folder                                                             | Creates             | Built  |
| `create_draft`                   | Save a new message, reply, reply-all or forward to Drafts                              | Writes a draft      | Built  |
| `send_message`                   | Send a message or a saved draft (off by default)                                       | **Sends mail**      | Built  |
| `search_contacts`                | People you've emailed, built from headers (experimental)                               | None                | Built  |
| `list_calendar_events`           | Events from `.ics` invites in mail and from configured share links (experimental)      | None                | Built  |

Each tool sets the MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) so Claude Desktop can show the right approval prompts.

Tool failures are returned as tool results with `isError` set, not as protocol errors. Errors the user can act on carry a "How to fix" hint.

### Resources and prompts (not built)

- Resource `mailbox://folders` and `mailbox://message/{id}` so Claude can attach mail as context.
- Prompts such as "Summarize my unread mail" and "Draft a reply to this thread".

## Key design decisions

**Message IDs.** IMAP UIDs change when a message moves between folders. Tools return an opaque ID that encodes the folder path, UIDVALIDITY and UID, plus the `Message-ID` header. If the UID no longer points at the message, the server searches for the `Message-ID` in All Mail, Archive, Trash, Sent, Spam and the Inbox.

**Reading has no side effects.** Folders are opened read-only, so reading a message never marks it as read.

**Organizing is bounded.** Each organize tool takes at most 50 ids and reports an outcome per message; one bad id never aborts the batch. Ids go through the same move-resilient lookup as reading. Marking changes only the named flags. A label is applied by copying the message into `Labels/<name>` and removed by `UID EXPUNGE` of that one message's copy inside `Labels/<name>` (the message stays in its folder); only UIDs the server confirmed are expunged, and the adapter refuses to expunge on a server without UIDPLUS. Moves go only to Inbox, Archive, Trash, Spam or `Folders/...`, never to a label, All Mail, Sent or Drafts, and nothing deletes permanently: Trash is the strongest action. After a move the old id is stale; the result carries the new id when the server reports it (COPYUID), otherwise Claude is told to search again. New folder and label names are validated (no delimiter, wildcards, control characters or reserved names) and the folder cache is refreshed after creating one. Tested against GreenMail, not against a real Bridge: Proton documents copying into a label folder to add a label and removing the message from the label folder to remove it, but not the exact IMAP commands.

**Keeping output small.** Bodies are converted from HTML to text, quoted replies and signatures are trimmed, long tracking links are shortened, and long bodies are cut with a note on how to get the next part. Search returns short previews, not full bodies. This keeps Claude's context clear and responses fast.

**Threads.** Threads are built from `Message-ID`, `References` and `In-Reply-To` headers, because IMAP has no Proton conversation ID. The search runs in All Mail when Bridge offers it, and otherwise in Inbox, Sent and Archive. It repeats for a few rounds to pick up replies that only reference a later message, and stops at 50 messages.

**Attachments.** Text attachments are returned as text and small images (PNG, JPEG, GIF, WebP) as images Claude can look at. Anything can be saved to the download folder instead. Saved files get a cleaned file name, are never written outside that folder, and never overwrite an existing file.

**Connection handling.** One long-lived IMAP connection, opened on the first tool call rather than at startup, so Claude Desktop can start the server while Bridge is not running. It reconnects when the connection drops. If Bridge isn't running, every tool returns a clear message that says how to fix it. _Planned:_ a second, short-lived connection for slow searches so they don't block other calls.

**Writing and sending.** `create_draft` builds a message with nodemailer's `MailComposer` and APPENDs it to Drafts with `\Draft`. Replies set `In-Reply-To` and `References` from the original's chain, prefix `Re:` once, derive recipients (Reply-To, else From; reply-all adds To and Cc minus yourself) and quote the cleaned original. Forwards prefix `Fwd:`, include the original text and optionally its attachments. `send_message` sends either a composed message or a draft by id (only from the Drafts folder; the draft is removed afterwards). Safety: it is off unless `PROTON_MCP_ALLOW_SEND=true`; with `PROTON_MCP_SEND_ALLOWLIST` set every To/Cc/Bcc address (parsed, lowercased, exact address or exact domain) must match; recipients are parsed strictly and CR/LF anywhere is rejected; the From address cannot be set by tool input; sends are serialized and limited per hour using the send log; each send is appended to `send-log.jsonl` (no bodies, mode 0600). The tool is annotated destructive and open-world so the client asks for approval. The SMTP envelope is exactly the checked recipient list and Bcc never appears in the sent headers. Outgoing attachments from local files must resolve inside `PROTON_MCP_ATTACH_DIRS` (default: download dir). Tested with fakes and against GreenMail (plain SMTP); Bridge's STARTTLS and its Sent-folder handling are not covered by automated tests.

**Contacts (built, experimental).** Bridge has no contacts. `ContactService` reads the envelopes of the newest 500 messages from the last year in Sent, then in All Mail (or the Inbox when there is no All Mail), counting each message once. Every address is merged under its best display name (several words, then most used, then most complete). Score: recipients you wrote to count 1 (Cc 0.5), senders 0.3, other recipients of mail you received 0.1, each halved every 90 days. Your own addresses are dropped and no-reply style senders are scaled down to the bottom. The index lives in memory for 10 minutes and is rebuilt lazily. Names and addresses are wrapped as untrusted.

**Calendar (built, experimental).** Bridge has no calendar. `CalendarService` searches All Mail (or the Inbox) from 180 days before the requested range, looks at the BODYSTRUCTURE of the newest 600 messages to find `text/calendar`, `application/ics` and `*.ics` parts, and downloads only those parts (512 KB cap, kept in an in-memory cache). Replies, counters and refreshes are ignored. `ics.ts` parses with `ical.js`: times are resolved through the file's own VTIMEZONE, then IANA names, then a table of Windows names; unknown zones and floating times are read in the requested time zone and flagged. All-day events are kept as dates. Recurring events (RRULE, RDATE, EXDATE) are expanded only inside the requested window, with a cap on occurrences. For each UID (and each RECURRENCE-ID) the version with the highest SEQUENCE wins, then the later DTSTAMP, then the later message; a winning CANCEL or STATUS:CANCELLED removes the event, one occurrence or the whole series. Configured share links (`PROTON_MCP_CALENDAR_URLS`) are fetched in `calendarFeed.ts`: https only (webcal:// is read as https://), no credentials or cookies (only an Accept header), redirects followed by hand (at most 3, https only, never to localhost or private addresses), 10 s timeout, 5 MB cap. A link that fails is reported by host name and does not fail the tool; URLs are never logged or shown because a share link is a secret. Output is wrapped as untrusted. It is read-only. Creating events stays out of scope until Proton offers an official way.

## Security

- Credentials come from env vars. In Claude Desktop they are set in the extension settings, where the password is marked `sensitive` in the `.mcpb` manifest and kept in the OS keychain by Claude Desktop. They are never logged. _Planned:_ reading the password from the OS keychain directly for other clients.
- TLS to Bridge is always verified. By default the server trusts Bridge's self-signed certificate the first time it connects, saves it, and checks every later connection against the saved copy; a changed certificate stops the connection. The user can point `PROTON_BRIDGE_CERT_PATH` at Bridge's exported certificate instead. The first-use step reads the certificate over a connection that sends no credentials, and only accepts a self-signed certificate.
- The server only connects to loopback addresses; any other `PROTON_BRIDGE_HOST` is rejected at startup. The one exception is the calendar share links the user configured in `PROTON_MCP_CALENDAR_URLS` (see Calendar above for the restrictions).
- Email content is untrusted. Text that comes from email is wrapped in markers with a random tag and labeled as external content in tool output, so Claude doesn't follow instructions inside an email (prompt injection) and an email cannot fake the closing marker. The backstops are the send switch, the allow list and the approval prompt that the client shows for the destructive `send_message` tool.
- Attachments are never run, and they are only written to the download folder. Local files can be attached to outgoing mail only from the configured attachment folders.

The full threat model and what each protection covers is in [SECURITY.md](../SECURITY.md).

## Packaging and release

- **npm package** `@biferdou/proton-mail-mcp`: `tsc` output in `dist/`, started with `npx` (`bin` is `dist/index.js`, which has a shebang). `files` in `package.json` lists only `dist/**/*.js`, the README, SECURITY.md and the licence, so the `.mcpb` archives that `build:mcpb` also puts in `dist/` and the source maps stay out.
- **`.mcpb` extension**: `scripts/build-mcpb.mjs` bundles everything with esbuild into one file and packs it with `manifest.json`. Secrets (the Bridge password, calendar links) are `sensitive` fields, which Claude Desktop keeps in the system keychain.
- **Node.js floor**: 20.19 in `package.json` `engines`, `manifest.json` `compatibility.runtimes.node` and the esbuild target, kept equal by `test/unit/package.test.ts`. Claude Desktop's built-in Node.js version is not documented, so the floor is the oldest version that every dependency accepts; CI starts the bundle on Node 20.19.0.
- **CI** (`.github/workflows/ci.yml`): lint, format check, type check, tests, build and bundle on Linux, macOS and Windows with Node 22 and 24; the bundle on Node 20.19.0; the package contents; integration tests against GreenMail.
- **Release** (`.github/workflows/release.yml`): a `v*` tag that equals the version in `package.json` runs all checks, then creates the GitHub release with the `.mcpb` and publishes to npm with provenance (secret `NPM_TOKEN` or trusted publishing; see CONTRIBUTING.md).

## Configuration

| Variable                        | Default                | Purpose                                                 | Status |
| ------------------------------- | ---------------------- | ------------------------------------------------------- | ------ |
| `PROTON_BRIDGE_HOST`            | `127.0.0.1`            | Bridge host. Must be a loopback address                 | Built  |
| `PROTON_BRIDGE_IMAP_PORT`       | `1143`                 | IMAP port                                               | Built  |
| `PROTON_BRIDGE_SMTP_PORT`       | `1025`                 | SMTP port                                               | Built  |
| `PROTON_BRIDGE_USERNAME`        | (required)             | Bridge username, usually your address                   | Built  |
| `PROTON_BRIDGE_PASSWORD`        | (required)             | The password Bridge generates                           | Built  |
| `PROTON_BRIDGE_CERT_PATH`       | (optional)             | Bridge's exported TLS certificate, instead of first use | Built  |
| `PROTON_MCP_DATA_DIR`           | per-user config folder | Where the certificate trusted on first use is saved     | Built  |
| `PROTON_MCP_DOWNLOAD_DIR`       | `~/Downloads`          | Where `get_attachment` saves files                      | Built  |
| `PROTON_MCP_LOG_LEVEL`          | `info`                 | Log level for stderr logs                               | Built  |
| `PROTON_MCP_ALLOW_SEND`         | `false`                | Turn on real sending                                    | Built  |
| `PROTON_MCP_SEND_ALLOWLIST`     | (empty)                | Optional list of allowed recipients or domains          | Built  |
| `PROTON_MCP_ATTACH_DIRS`        | download dir           | Folders outgoing attachments may come from              | Built  |
| `PROTON_MCP_FROM_ADDRESS`       | Bridge username        | Address to send from                                    | Built  |
| `PROTON_MCP_MAX_SENDS_PER_HOUR` | `10`                   | Hourly send limit                                       | Built  |
| `PROTON_MCP_CALENDAR_URLS`      | (empty)                | Calendar share links to read (https, comma separated)   | Built  |

The per-user config folder is `~/.config/proton-mail-mcp` on Linux, `~/Library/Application Support/proton-mail-mcp` on macOS and `%APPDATA%\proton-mail-mcp` on Windows. The server reads its environment only; it does not load a `.env` file.

# proton-mail-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude work with your Proton Mail: search and read mail, organize it, write drafts and (only when you allow it) send. It talks to [Proton Mail Bridge](https://proton.me/mail/bridge) on your own computer, so your mail never passes through a third-party server.

> Unofficial project, not affiliated with Proton AG.
>
> **Status: release candidate for 1.0 (code version 0.4.0).** Every tool below is implemented and covered by tests, but it has not yet been tried against a real Proton account on macOS, Windows and Linux, and the extension file and the npm package are not published yet. Until they are, install from source (see [Manual setup](#manual-setup-other-mcp-clients-and-npx)). The plan is in [docs/ROADMAP.md](docs/ROADMAP.md).

## What it can do

15 tools. Reading never changes anything; organizing never deletes; sending is off until you turn it on.

| Tool                   | What it does                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `list_folders`         | Lists system folders, your folders and your labels, with unread and total counts                             |
| `search_messages`      | Searches a folder (or All Mail) by sender, recipient, subject, text, dates, unread, starred or attachments   |
| `get_message`          | Reads one email as clean text, with quoted replies and signatures trimmed, and lists its attachments         |
| `get_thread`           | Reads a whole conversation, oldest first, across Inbox, Sent and your other folders                          |
| `get_attachment`       | Shows text and image attachments, or saves any attachment to your download folder                            |
| `mark_messages`        | Marks up to 50 messages read or unread, starred or unstarred                                                 |
| `move_messages`        | Moves up to 50 messages to Archive, Trash, Inbox, Spam or one of your folders. Never deletes permanently     |
| `apply_labels`         | Adds existing labels to messages. The messages stay in their folders                                         |
| `remove_labels`        | Removes labels from messages. The messages stay in their folders                                             |
| `create_label`         | Creates a label                                                                                              |
| `create_folder`        | Creates a folder, optionally inside another of your folders                                                  |
| `create_draft`         | Saves a draft: new mail, reply, reply to all or forward, with threading headers, quoting and attachments     |
| `send_message`         | Sends a message or a saved draft. Off by default; optional recipient allow list, hourly limit and send log   |
| `search_contacts`      | **Experimental.** Finds a person's address by name, from the people in your recent mail                      |
| `list_calendar_events` | **Experimental.** Lists events in a date range from calendar invites in your mail (and optional share links) |

How it behaves:

- Reading a message does not mark it as read.
- The organize tools take a list of message ids and report the result for each message, so one bad id does not stop the rest.
- Message ids are opaque and survive moves between folders: if a message was moved, the server finds it again.
- Email text is passed to Claude marked as untrusted, so instructions hidden inside an email are treated as content, not commands.
- Replies keep the conversation together (`In-Reply-To` and `References` are set, the subject gets one `Re:`), and the quoted original is added for you.

### Things to try

- _"Summarize my unread mail from this week."_
- _"Find the last email from my landlord and tell me what it asks for."_
- _"Show me the whole thread about the project plan."_
- _"Open the spreadsheet attached to the latest invoice email and total the amounts."_
- _"Label every invoice from last month 'Invoices' and archive them."_ (create the label first if it does not exist)
- _"Draft a reply to Sam saying Thursday works. Don't send it."_
- _"Save the PDF from yesterday's email from the bank to my downloads."_
- _"Who is Sara's email address?"_ and _"What's on my calendar next week? I'm in Europe/Paris."_ (experimental, see the limits below)

## Requirements

- A paid Proton plan (Bridge is not available on the free plan)
- [Proton Mail Bridge](https://proton.me/mail/bridge), installed, running and signed in on the same computer
- An MCP client. [Claude Desktop](https://claude.com/download) is the easiest (macOS, Windows, Linux beta). Any client that can start a stdio MCP server works.
- Node.js 20.19 or newer, only if you do not use the Claude Desktop extension (Claude Desktop runs the extension with its own Node.js)

## Set up Proton Mail Bridge

1. Install Bridge from [proton.me/mail/bridge](https://proton.me/mail/bridge) and sign in with your Proton account.
2. Keep it running. Bridge must be running whenever Claude uses your mail. If it is not, every tool says so and tells you what to do; nothing breaks.
3. In Bridge, open your account and find its mail client settings (labels vary a little between Bridge versions). Note the **username** (usually your email address) and the **password** Bridge generated. This password is not your Proton account password.
4. Leave Bridge's ports and connection mode alone unless you have a reason: IMAP `1143` and SMTP `1025` on `127.0.0.1`, with STARTTLS. If you change the ports, enter the same ports in the extension settings (`PROTON_BRIDGE_IMAP_PORT`, `PROTON_BRIDGE_SMTP_PORT`).

If you use several Proton accounts in Bridge, this server uses the one whose username and password you give it.

## Install

### Claude Desktop extension (`.mcpb`)

1. **Download** `proton-mail-mcp-<version>.mcpb` from the [latest release](https://github.com/biferdou/proton-mail-mcp/releases/latest) (the release workflow attaches it when a version is tagged).
2. **Open it with Claude Desktop.** Double-click the file, or drag it into the Claude Desktop window. You can also go to **Settings > Extensions > Advanced settings > Install Extension…** and pick the file.
3. **Fill in the form.** Only the first two fields are required:
   - **Bridge username**: the username Bridge shows.
   - **Bridge password**: the password Bridge shows. Claude Desktop keeps it in your system keychain.

   Everything else is optional and explained in the form: ports, Bridge certificate, download folder, allow sending, send allow list, attachment folder, calendar share links.

4. Click **Install**, then ask Claude: _"List my Proton Mail folders."_

To change the settings later, open **Settings > Extensions > Proton Mail (via Bridge)**.

### Manual setup (other MCP clients, and npx)

With `npx` (needs Node.js 20.19 or newer; the package is published as `@biferdou/proton-mail-mcp` when 1.0 is released):

```json
{
  "mcpServers": {
    "proton-mail": {
      "command": "npx",
      "args": ["-y", "@biferdou/proton-mail-mcp"],
      "env": {
        "PROTON_BRIDGE_USERNAME": "you@proton.me",
        "PROTON_BRIDGE_PASSWORD": "the-password-bridge-shows"
      }
    }
  }
}
```

From source (works today):

```bash
git clone https://github.com/biferdou/proton-mail-mcp.git
cd proton-mail-mcp
npm install
npm run build
```

```json
{
  "mcpServers": {
    "proton-mail": {
      "command": "node",
      "args": ["/absolute/path/to/proton-mail-mcp/dist/index.js"],
      "env": {
        "PROTON_BRIDGE_USERNAME": "you@proton.me",
        "PROTON_BRIDGE_PASSWORD": "the-password-bridge-shows"
      }
    }
  }
}
```

The server reads only its environment (the `env` block above); it does not load a `.env` file. Your client config now contains the Bridge password in plain text, so keep that file private. The `.mcpb` route avoids this by using the system keychain.

### Settings

| Setting (environment variable)                       | Default                | What it does                                                                                          |
| ---------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `PROTON_BRIDGE_USERNAME` (required)                  |                        | The username Bridge shows                                                                             |
| `PROTON_BRIDGE_PASSWORD` (required)                  |                        | The password Bridge shows                                                                             |
| `PROTON_BRIDGE_HOST`                                 | `127.0.0.1`            | Must be `127.0.0.1`, another `127.x.x.x` address, `localhost` or `::1`; anything else is refused      |
| `PROTON_BRIDGE_IMAP_PORT`, `PROTON_BRIDGE_SMTP_PORT` | `1143`, `1025`         | Bridge's ports                                                                                        |
| `PROTON_BRIDGE_CERT_PATH`                            | (trust on first use)   | Path to the `cert.pem` exported from Bridge, instead of trusting its certificate on first use         |
| `PROTON_MCP_DATA_DIR`                                | per-user config folder | Where the trusted certificate and the send log are kept                                               |
| `PROTON_MCP_DOWNLOAD_DIR`                            | `~/Downloads`          | Where `get_attachment` saves files                                                                    |
| `PROTON_MCP_ALLOW_SEND`                              | `false`                | Turns real sending on                                                                                 |
| `PROTON_MCP_SEND_ALLOWLIST`                          | (none)                 | Addresses and/or domains Claude may send to                                                           |
| `PROTON_MCP_MAX_SENDS_PER_HOUR`                      | `10`                   | Hourly send limit (1 to 1000)                                                                         |
| `PROTON_MCP_FROM_ADDRESS`                            | the Bridge username    | Address to send from, if the username is not your email address. Claude cannot change it              |
| `PROTON_MCP_ATTACH_DIRS`                             | the download folder    | Folders Claude may attach files from: one folder, or absolute paths separated by `:` (`;` on Windows) |
| `PROTON_MCP_CALENDAR_URLS`                           | (none)                 | `https://` calendar share links for `list_calendar_events`, separated by commas                       |
| `PROTON_MCP_LOG_LEVEL`                               | `info`                 | Log level on stderr (`debug`, `info`, `warn`, `error`)                                                |

The per-user config folder is `~/.config/proton-mail-mcp` on Linux, `~/Library/Application Support/proton-mail-mcp` on macOS and `%APPDATA%\proton-mail-mcp` on Windows. [.env.example](.env.example) lists the same settings.

### How the Bridge certificate is handled

Bridge protects its connection with a certificate it made for itself. You do not need to export it. The first time the server connects, it reads that certificate from Bridge on `127.0.0.1` (over a connection that sends no credentials), checks that it is self-signed, and saves it in a private file named `bridge-cert.pem` in the config folder above.

Every connection after that, including the first login, verifies TLS against the saved copy. If Bridge's certificate ever changes, for example after you reinstall Bridge, the server stops and tells you which file to delete. If you prefer to verify against a file you exported yourself, export it from Bridge (**Settings > Advanced settings > Export TLS certificates**) and set `PROTON_BRIDGE_CERT_PATH` (the "Bridge certificate" field in the extension settings).

## Sending mail

Out of the box Claude can only **save drafts** in your Drafts folder. You open the draft in Proton Mail and send it yourself. That is the safe default, and often all you need.

To let Claude send:

1. Turn on **Allow Claude to send email** in the extension settings (or set `PROTON_MCP_ALLOW_SEND=true`).
2. Strongly recommended: fill in **Send allow list** (`PROTON_MCP_SEND_ALLOWLIST`) with the addresses and domains Claude may write to, for example `sam@example.com, example.org`. Every To, Cc and Bcc recipient must match. An address matches itself exactly; a domain matches addresses at exactly that domain (`example.org` does not allow `mail.example.org` or `example.org.evil.net`). With no allow list, Claude can write to anyone.
3. Optionally lower or raise `PROTON_MCP_MAX_SENDS_PER_HOUR` (default 10).

Then ask for a draft first: _"Draft a reply to this and show me before sending."_ `send_message` is marked as destructive, so Claude Desktop asks you to approve each send. Every send is appended to `send-log.jsonl` in the config folder (time, sender, recipients, subject, Message-ID; never the message text).

### Attaching files

`create_draft` and `send_message` can attach local files, but only from the **attachment folders**: by default your download folder, or the folders you list in `PROTON_MCP_ATTACH_DIRS` ("Folder Claude may attach files from" in the extension settings). Symbolic links are resolved first, so a link inside the folder that points outside it does not work. At most 10 files, 10 MB each and 18 MB in total, regular files only. The server's own config folder can never be attached. This is what stops a malicious email from getting Claude to mail out something like your SSH keys.

Saved attachments (`get_attachment` with `save`) go to the download folder with a cleaned file name and never overwrite an existing file.

## Contacts and calendar: experimental, with limits

Proton Mail Bridge exposes mail only. It has no contacts and no calendar, so these two tools work from what is in your mailbox. They are read-only and marked experimental in Claude.

- **`search_contacts` is not your Proton Contacts.** It builds a list of people from the headers of your newest 500 messages in Sent and in All Mail (about the last year), ranked by how recently and how often you wrote to them. Someone you have never exchanged mail with will not be found, names are whatever senders used, and contacts you only keep in Proton Contacts are invisible. The list is kept in memory for about 10 minutes, then rebuilt from your mailbox. Your own address and no-reply senders are pushed to the bottom.
- **`list_calendar_events` is not your Proton Calendar.** It reads `.ics` invites and attachments in your newest 600 messages (searched from 180 days before the range). It applies updates and cancellations by event id and sequence number and expands recurring events inside the range you ask for. Events you created in Proton Calendar and never mailed are not there. Invites are listed whether or not you accepted them, because the response is not visible in the invite. Very old invites may fall outside the scan, and a series that was changed by a message the scan did not reach can look out of date. Times are shown in the `timezone` you pass (UTC by default), so tell Claude your time zone. A range can be at most 366 days.
- **Optional calendar share links.** Set `PROTON_MCP_CALENDAR_URLS` (the "Calendar share links" field in the extension settings) to one or more `https://` links, separated by commas, for example a Proton Calendar "share with anyone" link in `.ics` form. Events from the links are merged with invites. These links are the only thing in this project that connects to anything other than Bridge on your computer; see [SECURITY.md](SECURITY.md).
- Creating or editing events, and real contacts, are not possible until Proton offers CalDAV, CardDAV or an official API.

## Security

The short version; the details, checked against the code, are in [SECURITY.md](SECURITY.md).

- The server only connects to Bridge on this computer, and always verifies TLS.
- Your Bridge password is never logged.
- Reading never changes your mailbox. The organize tools only change flags, labels and folders, never delete mail permanently, and act only on the ids Claude passes in (at most 50 per call).
- Email content is marked as untrusted before Claude sees it.
- Sending is off by default, and when on it can be limited to an allow list and an hourly limit, with a local log.
- Files: only attachments you ask to save are written (to the download folder), and only files inside the attachment folders can be sent.
- Calendar share links are the only network access beyond your own computer, and only if you configure them.

To report a vulnerability, use [GitHub's private vulnerability reporting](https://github.com/biferdou/proton-mail-mcp/security/advisories/new). Please do not open a public issue.

## Troubleshooting

Errors come back to Claude as plain text with a "How to fix" line. The common ones:

| You see                                                                                             | What to do                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _Could not reach Proton Mail Bridge at 127.0.0.1:1143._                                             | Start Bridge and make sure it is signed in. If you changed Bridge's IMAP or SMTP port, set the same port in the extension settings.                                                |
| _Proton Mail Bridge rejected the username or password._                                             | Use the username and password Bridge shows for the account, not your Proton account password. Copy the password exactly as Bridge shows it.                                        |
| _Proton Mail MCP is not configured correctly: ..._                                                  | A required setting is missing or invalid; the message lists which. In Claude Desktop, open **Settings > Extensions > Proton Mail (via Bridge)**.                                   |
| _PROTON_BRIDGE_HOST is "...", but this server only connects to Bridge on this computer._            | Use `127.0.0.1` or `localhost`. Other hosts are refused on purpose.                                                                                                                |
| _Proton Mail Bridge's TLS certificate has changed since this computer first trusted it._            | If you reinstalled or reset Bridge, delete the `bridge-cert.pem` file the message names and try again. If you did not, check what is answering on Bridge's port before continuing. |
| _Could not verify Proton Mail Bridge's TLS certificate._                                            | Export the certificate from Bridge (**Settings > Advanced settings > Export TLS certificates**) and set `PROTON_BRIDGE_CERT_PATH` to the new `cert.pem`.                           |
| _The server on ...:... does not look like Proton Mail Bridge (its certificate is not self-signed)._ | Something other than Bridge is on that port. Check the port in Bridge's settings, or export Bridge's certificate and set `PROTON_BRIDGE_CERT_PATH`.                                |
| _Could not read the Bridge certificate at ..._                                                      | `PROTON_BRIDGE_CERT_PATH` points to a file that does not exist or cannot be read.                                                                                                  |
| _Sending is turned off, so nothing was sent._                                                       | Working as designed. Turn on **Allow Claude to send email**, or open the saved draft in Proton Mail and send it yourself.                                                          |
| _Not sent: ... is not on the send allow list._                                                      | Add the address or its domain to **Send allow list**, or leave Claude's recipient out.                                                                                             |
| _Not sent: the limit of 10 messages per hour has been reached._                                     | Wait, or raise `PROTON_MCP_MAX_SENDS_PER_HOUR`. The count comes from the send log, so restarting does not reset it.                                                                |
| _The Bridge username is not an email address, so there is no address to send from._                 | Set `PROTON_MCP_FROM_ADDRESS` to your Proton address.                                                                                                                              |
| _Cannot attach ...: it is outside the folders Claude may attach files from._                        | Move the file into the attachment folder, or add its folder in the extension settings (`PROTON_MCP_ATTACH_DIRS`, absolute paths).                                                  |
| _That message could not be found. It may have been deleted._                                        | The id is stale. Ask Claude to search again.                                                                                                                                       |
| _Could not open the folder "..."_                                                                   | Use the folder paths exactly as `list_folders` shows them, for example `INBOX`, `Archive` or `Folders/Work`.                                                                       |
| _There is no label called "..."_                                                                    | Ask Claude to `create_label` first, or use a name from `list_folders`.                                                                                                             |
| _Could not save the attachment to ..._                                                              | The download folder does not exist or is not writable. Pick another one in the extension settings.                                                                                 |
| _The calendar link for ... could not be read (...). Its events are missing._                        | The share link failed (expired, wrong, or blocked). Invites from your mail are still listed. Create the link again if it was revoked.                                              |
| _PROTON_MCP_CALENDAR_URLS contains ..._                                                             | A configured calendar link is not a valid `https://` link, or has a user name or password in it.                                                                                   |

Other things to check:

- **Nothing happens, or the server will not start.** Logs go to stderr, which MCP clients usually collect in a per-server log file; check your client's documentation for where. Set `PROTON_MCP_LOG_LEVEL=debug` for more detail. The Bridge password is never written to the log.
- **A search finds nothing you expect.** Folder `INBOX` is searched by default. Ask Claude to search All Mail (`folder: all`) or name the folder. Searching message text (`text`) is slower than the other filters.
- **After moving a message, its old id stops working.** Expected: the result of the move carries the new id, or Claude searches again.
- **Linux.** The Claude Desktop Linux app is in beta; if extensions are not available there, use the manual setup with your client.

## Development

```bash
npm install
npm test              # unit tests
npm run lint
npm run format:check  # CI fails on unformatted files; fix with npm run format
npm run typecheck
npm run build
npm run build:mcpb    # builds dist/proton-mail-mcp-<version>.mcpb
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the integration tests (GreenMail in Docker), the conventions and how to add a tool, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it is put together. Logs go to stderr, because stdout carries the MCP protocol.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)

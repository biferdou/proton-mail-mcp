# proton-mail-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude work with your Proton Mail: read, search, organize, draft and (when you allow it) send email. It talks to [Proton Mail Bridge](https://proton.me/mail/bridge) on your own computer, so your mail never passes through a third-party server.

> Unofficial project, not affiliated with Proton AG. Status: early development (Milestone 1: read and search). See [docs/ROADMAP.md](docs/ROADMAP.md).

## What works today

| Tool              | What it does                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `list_folders`    | Lists system folders, your folders and your labels, with unread and total counts                           |
| `search_messages` | Searches a folder (or All Mail) by sender, recipient, subject, text, dates, unread, starred or attachments |
| `get_message`     | Reads one email as clean text, with quoted replies and signatures trimmed, and lists its attachments       |
| `get_thread`      | Reads a whole conversation, oldest first, across Inbox, Sent and your other folders                        |
| `get_attachment`  | Shows text and image attachments, or saves any attachment to your download folder                          |

Everything is read-only for now: reading a message does not mark it as read. Email text is passed to Claude marked as untrusted, so instructions hidden inside an email are treated as content, not commands.

Things to try:

- _"Summarize my unread mail from this week."_
- _"Find the last email from my landlord and tell me what it asks for."_
- _"Show me the whole thread about the project plan."_
- _"Open the spreadsheet attached to the latest invoice email and total the amounts."_

More tools are on the way: labels, moving mail, drafts and (opt-in) sending. The full plan is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

- A paid Proton plan (Bridge isn't available on the free plan)
- [Proton Mail Bridge](https://proton.me/mail/bridge), installed, running and signed in
- [Claude Desktop](https://claude.com/download) on macOS, Windows or Linux (the Linux app is in beta and runs on Ubuntu 22.04+ and Debian 12+)

You don't need to install Node.js: Claude Desktop runs the extension with its own.

## Install in Claude Desktop

1. **Download** `proton-mail-mcp-<version>.mcpb` from the [latest release](https://github.com/biferdou/proton-mail-mcp/releases/latest).
2. **Open it with Claude Desktop.** Double-click the file, or drag it into the Claude Desktop window. You can also go to **Settings > Extensions > Advanced settings > Install Extension…** and pick the file.
3. **Fill in the form.** Claude Desktop asks for two things, both shown in Proton Mail Bridge when you click your account:
   - **Bridge username**: usually your email address.
   - **Bridge password**: the password Bridge shows. It is _not_ your Proton account password. Claude Desktop keeps it in your system keychain.

   Leave the ports and the certificate empty unless you changed them in Bridge.

4. Click **Install**, then ask Claude: _"List my Proton Mail folders."_

To change the settings later, open **Settings > Extensions > Proton Mail (via Bridge)**.

### How the Bridge certificate is handled

Bridge protects its connection with a certificate it made for itself. You don't need to export it. The first time the extension connects, it reads that certificate from Bridge on `127.0.0.1`, checks that it is self-signed, and saves it in a private file:

| OS      | Saved at                                                        |
| ------- | --------------------------------------------------------------- |
| Linux   | `~/.config/proton-mail-mcp/bridge-cert.pem`                     |
| macOS   | `~/Library/Application Support/proton-mail-mcp/bridge-cert.pem` |
| Windows | `%APPDATA%\proton-mail-mcp\bridge-cert.pem`                     |

Every connection after that, including the first login, verifies TLS against the saved copy. If Bridge's certificate ever changes, for example after you reinstall Bridge, the extension stops and tells you which file to delete. If you prefer, export the certificate from Bridge (**Settings > Advanced settings > Export TLS certificates**) and pick that `cert.pem` in the extension's settings instead.

### Manual setup (other MCP clients)

If your client doesn't support `.mcpb` extensions, build the server and point the client at it:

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

This needs Node.js 22 or newer. All settings are listed in [.env.example](.env.example).

## Security

- The server only connects to Bridge on `127.0.0.1`, and always verifies TLS.
- Your Bridge password is never logged.
- Sending email will be off by default when it arrives.

## Development

```bash
npm install
npm test          # unit tests
npm run lint
npm run typecheck
npm run build
npm run build:mcpb  # builds dist/proton-mail-mcp-<version>.mcpb
```

To publish a release, bump the version in `package.json`, `manifest.json` and `src/version.ts`, then push a tag such as `v0.1.0`. The release workflow builds the `.mcpb` and attaches it to a GitHub release.

Logs go to stderr, because stdout carries the MCP protocol.

## License

[MIT](LICENSE)

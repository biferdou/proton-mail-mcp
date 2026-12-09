# proton-mail-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude work with your Proton Mail: read, search, organize, draft and (when you allow it) send email. It talks to [Proton Mail Bridge](https://proton.me/mail/bridge) on your own computer, so your mail never passes through a third-party server.

> Unofficial project, not affiliated with Proton AG. Status: early development (Milestone 0). See [docs/ROADMAP.md](docs/ROADMAP.md).

## What works today

| Tool           | What it does                                                                     |
| -------------- | -------------------------------------------------------------------------------- |
| `list_folders` | Lists system folders, your folders and your labels, with unread and total counts |

More tools are on the way: search, read, threads, labels, drafts and sending. The full plan is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

- A paid Proton plan (Bridge isn't available on the free plan)
- [Proton Mail Bridge](https://proton.me/mail/bridge), installed and signed in
- Node.js 22 or newer
- Claude Desktop (or any other MCP client)

## Setup

1. **Get your Bridge credentials.** In Proton Mail Bridge, open your account and note the IMAP username and the password Bridge shows. This is not your Proton account password.
2. **Export Bridge's certificate.** In Bridge, go to Settings > Advanced settings > Export TLS certificates, and save `cert.pem` somewhere safe.
3. **Build the server** (until it is published to npm):

   ```bash
   git clone https://github.com/biferdou/proton-mail-mcp.git
   cd proton-mail-mcp
   npm install
   npm run build
   ```

4. **Add it to Claude Desktop.** Open Settings > Developer > Edit Config and add:

   ```json
   {
     "mcpServers": {
       "proton-mail": {
         "command": "node",
         "args": ["/absolute/path/to/proton-mail-mcp/dist/index.js"],
         "env": {
           "PROTON_BRIDGE_USERNAME": "you@proton.me",
           "PROTON_BRIDGE_PASSWORD": "the-password-bridge-shows",
           "PROTON_BRIDGE_CERT_PATH": "/absolute/path/to/cert.pem"
         }
       }
     }
   }
   ```

5. Restart Claude Desktop and ask: _"List my Proton Mail folders."_

All settings are listed in [.env.example](.env.example).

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
```

Logs go to stderr, because stdout carries the MCP protocol.

## License

[MIT](LICENSE)

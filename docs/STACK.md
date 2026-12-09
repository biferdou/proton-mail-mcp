# STACK

Technology choices for the Proton Mail MCP server (working name: `proton-mail-mcp`).

## Summary

| Layer              | Choice                                                         | Why                                                                                    |
| ------------------ | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Language           | TypeScript (strict mode)                                       | Most mature official MCP SDK; type safety for tool schemas                             |
| Runtime            | Node.js 22 LTS (or newer LTS)                                  | Ships with Claude Desktop extensions; works with `npx`                                 |
| MCP SDK            | `@modelcontextprotocol/sdk` v1.x (stable)                      | Official SDK. v2 is in beta; migrate once it is stable                                 |
| Transport          | stdio                                                          | Claude Desktop launches local servers over stdio                                       |
| Mail access        | Proton Mail Bridge (IMAP + SMTP on localhost)                  | The only supported way to reach Proton mail with standard protocols. Needs a paid plan |
| IMAP client        | `imapflow`                                                     | Modern, promise-based, supports IDLE, search, flags, folders                           |
| SMTP client        | `nodemailer`                                                   | De facto standard for sending mail in Node                                             |
| MIME parsing       | `mailparser`                                                   | Turns raw messages into text, HTML, and attachments                                    |
| HTML to text       | `html-to-text`                                                 | Keeps message bodies short and readable for Claude                                     |
| Calendar parsing   | `node-ical` or `ical.js`                                       | Reads `.ics` invites and shared calendar links                                         |
| Input validation   | `zod`                                                          | Used by the MCP SDK for tool input schemas                                             |
| Config and secrets | Env vars + OS keychain (`@napi-rs/keyring` or similar)         | Bridge password never stored in plain text                                             |
| Logging            | `pino`, written to stderr only                                 | stdout is reserved for the MCP protocol                                                |
| Testing            | `vitest` + a local test IMAP/SMTP server (GreenMail in Docker) | Run the full suite without a real Proton account                                       |
| Lint and format    | ESLint + Prettier (or Biome)                                   | Consistent style for contributors                                                      |
| Build              | `tsup` (or plain `tsc`)                                        | Single bundled output for npm and the extension                                        |
| Packaging          | npm package + `.mcpb` Claude Desktop extension                 | `npx` for developers, one-click install for everyone else                              |
| CI                 | GitHub Actions                                                 | Lint, type check, test, and release on tag                                             |
| License            | MIT                                                            | Simple and permissive, common for MCP servers                                          |

## Proton Mail Bridge facts the design relies on

- Bridge runs on the user's machine and exposes IMAP (default port 1143) and SMTP (default port 1025) on `127.0.0.1`.
- Bridge generates its own password per account. This is not the Proton account password.
- Bridge uses a self-signed certificate. The server must trust Bridge's exported certificate rather than turning off TLS checks.
- Proton labels appear as IMAP folders under `Labels/`, and folders appear under `Folders/`.
- Bridge does not support calendar or contacts (no CalDAV or CardDAV).

## Explicitly not chosen

- **Python:** a good option, but the TypeScript SDK and the `.mcpb` packaging path are smoother for Claude Desktop.
- **Proton's private web API (unofficial clients like hydroxide):** they could reach calendar and contacts, but they are unsupported, break when Proton changes things, and handle the user's main password. They may be an opt-in experiment later, never the default.
- **Remote HTTP transport:** not needed for Claude Desktop. It can be added later if someone wants to self-host.

## Sources

- MCP TypeScript SDK: https://ts.sdk.modelcontextprotocol.io/
- MCP Bundles (MCPB): https://github.com/modelcontextprotocol/mcpb
- Claude Desktop extensions: https://www.anthropic.com/engineering/desktop-extensions
- Proton DAV feature request: https://protonmail.uservoice.com/forums/932842-proton-calendar/suggestions/45730093-dav-support-for-contacts-calendar

# STACK

Technology choices for the Proton Mail MCP server (`proton-mail-mcp`).

Everything in the summary table is in use, except where it says _planned_; see [ROADMAP.md](ROADMAP.md).

## Summary

| Layer                | Choice                                                                                          | Why                                                                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language             | TypeScript (strict mode)                                                                        | Most mature official MCP SDK; type safety for tool schemas                                                                                                                                                                                                           |
| Runtime              | Node.js 20.19 or newer to run; 22 or newer to develop                                           | Works with `npx`. The `.mcpb` extension runs on the Node.js built into Claude Desktop, whose version is not documented, so the floor is the oldest one every dependency accepts, and CI starts the bundle on 20.19.0. vitest needs 22                                |
| MCP SDK              | `@modelcontextprotocol/sdk` v1.x (stable)                                                       | Official SDK. v2 is in beta; migrate once it is stable                                                                                                                                                                                                               |
| Transport            | stdio                                                                                           | Claude Desktop launches local servers over stdio                                                                                                                                                                                                                     |
| Mail access          | Proton Mail Bridge (IMAP + SMTP on localhost)                                                   | The only supported way to reach Proton mail with standard protocols. Needs a paid plan                                                                                                                                                                               |
| IMAP client          | `imapflow`                                                                                      | Modern, promise-based, supports IDLE, search, flags, folders                                                                                                                                                                                                         |
| SMTP client and MIME | `nodemailer`                                                                                    | De facto standard for sending mail in Node                                                                                                                                                                                                                           |
| MIME parsing         | `mailparser`                                                                                    | Turns raw messages into text, HTML, and attachments                                                                                                                                                                                                                  |
| HTML to text         | `html-to-text`                                                                                  | Keeps message bodies short and readable for Claude                                                                                                                                                                                                                   |
| Calendar parsing     | `ical.js` (Mozilla; bundles with esbuild, no native code)                                       | Reads `.ics` invites and shared calendar links                                                                                                                                                                                                                       |
| Input validation     | `zod`                                                                                           | Used by the MCP SDK for tool input schemas                                                                                                                                                                                                                           |
| Config and secrets   | Env vars. In Claude Desktop the password field is `sensitive`, so it is kept in the OS keychain | Bridge password never stored in plain text. Planned: read the OS keychain directly (`@napi-rs/keyring` or similar) for other clients                                                                                                                                 |
| Logging              | `pino`, written to stderr only                                                                  | stdout is reserved for the MCP protocol                                                                                                                                                                                                                              |
| Testing              | `vitest`: unit tests with hand-written fakes, integration tests against GreenMail in Docker     | Run the full suite without a real Proton account                                                                                                                                                                                                                     |
| Lint and format      | ESLint (`typescript-eslint`) + Prettier                                                         | Consistent style for contributors. `no-console` keeps stdout clean                                                                                                                                                                                                   |
| Build                | `tsc` for the npm package, `esbuild` for the extension                                          | The extension is one bundled file with no `node_modules`                                                                                                                                                                                                             |
| Packaging            | npm package + `.mcpb` Claude Desktop extension                                                  | `npx` for developers, one-click install for everyone else. The npm tarball holds only compiled JavaScript, the README, SECURITY.md and the licence; it is published with provenance by the release workflow (not yet published)                                      |
| CI                   | GitHub Actions                                                                                  | Lint, format check, type check, tests and builds on Linux, macOS and Windows (Node 22 and 24); bundle smoke test on Node 20.19.0; package contents check; integration tests (IMAP and SMTP) on Linux; on a tag: checks, GitHub release with the `.mcpb`, npm publish |
| License              | MIT                                                                                             | Simple and permissive, common for MCP servers                                                                                                                                                                                                                        |

## Proton Mail Bridge facts the design relies on

- Bridge runs on the user's machine and exposes IMAP (default port 1143) and SMTP (default port 1025) on `127.0.0.1`.
- Bridge generates its own password per account. This is not the Proton account password.
- Bridge uses a self-signed certificate. The server trusts it on first use and pins it, or verifies against Bridge's exported certificate, rather than turning off TLS checks.
- Bridge's IMAP port uses STARTTLS by default.
- Bridge exposes an All Mail folder, which thread lookup and finding moved messages rely on.
- Proton labels appear as IMAP folders under `Labels/`, and folders appear under `Folders/`. Copying a message into `Labels/<name>` applies the label while it stays in its folder, and deleting it from `Labels/<name>` removes only the label (per Proton's Bridge documentation; the exact commands are not specified there, so this is verified only against GreenMail).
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

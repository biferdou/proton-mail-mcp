# Existing Proton Mail MCP servers

Snapshot from a GitHub search on 2026-12-09. Stars and dates change quickly, so treat this as a starting point.

| Project                                                                                     | Stars | Language   | Approach        | Notes                                                                                              |
| ------------------------------------------------------------------------------------------- | ----- | ---------- | --------------- | -------------------------------------------------------------------------------------------------- |
| [googlarz/proton-mail-bridge-client](https://github.com/googlarz/proton-mail-bridge-client) | 103   | JavaScript | Bridge          | 100+ tools, read-only and drafts-only modes, audit log, undo for bulk actions. The project to beat |
| [jorgenclaw/proton-mcp](https://github.com/jorgenclaw/proton-mcp)                           | 34    | JavaScript | Mixed           | Mail, Pass, Drive, Calendar, VPN. Last push April 2026                                             |
| [chandshy/mailpouch](https://github.com/chandshy/mailpouch)                                 | 17    | TypeScript | Bridge          | 69 tools, permission-gated                                                                         |
| [sethbang/proton-mail-mcp](https://github.com/sethbang/proton-mail-mcp)                     | 12    | TypeScript | Bridge          | Owns the unscoped npm name `proton-mail-mcp`                                                       |
| [miketigerblue/proton-bridge-mcp](https://github.com/miketigerblue/proton-bridge-mcp)       | 10    | Python     | Bridge          | Loopback-only                                                                                      |
| [fbossiere/proton-safe-mcp](https://github.com/fbossiere/proton-safe-mcp)                   | 8     | Python     | Bridge          | Draft-only, out-of-band human approval                                                             |
| [Maytrella007/protonlite](https://github.com/Maytrella007/protonlite)                       | 7     | Python     | Private API     | No Bridge, free plan, calendar and contacts too                                                    |
| [just-an-oldsalt/proto-mcp](https://github.com/just-an-oldsalt/proto-mcp)                   | 6     | Go         | Bridge          | macOS daemon, consent-gated                                                                        |
| [filippofinke/protonmail-rs](https://github.com/filippofinke/protonmail-rs)                 | 6     | Rust       | Private API     | Own OpenPGP implementation                                                                         |
| [DreamC0der-AI/proton-mail-mcp](https://github.com/DreamC0der-AI/proton-mail-mcp)           | 5     | Python     | Bridge + SQLite | Local full-text search index                                                                       |

## What this means for us

- The space is crowded. Tool count is not a way to stand out: one project already has more than 100.
- More tools is not better for Claude. A small, well-described tool set uses less context and gets picked correctly more often.
- Safety features (read-only mode, drafts-only, audit log) are becoming the norm, so ours need to be at least that good.

## Proposed differentiators

1. **Small, sharp tool set** (about 13 tools, see ARCHITECTURE.md) with output tuned for Claude: clean text bodies, real threads, compact search results.
2. **One-click install** as a Claude Desktop extension (`.mcpb`), with Bridge setup checks and plain-language error messages. Most others need manual JSON config.
3. **Safe by default:** drafts-only until sending is turned on, recipient allow list, local send log, and email content marked as untrusted.
4. **Quality for a first open source project:** tests against a real IMAP server in CI, on macOS, Windows and Linux.

## Naming

The unscoped npm name `proton-mail-mcp` is taken, so the package is published as `@biferdou/proton-mail-mcp`. The GitHub repo name stays the same.

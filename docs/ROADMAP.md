# ROADMAP

Release plan for the Proton Mail MCP server (`proton-mail-mcp`). Each milestone ends with something usable in Claude Desktop.

## Milestone 0: Scope and setup (v0.0.x)

- [x] Review the existing Proton MCP servers and write down what they do well and where they fall short (see [LANDSCAPE.md](LANDSCAPE.md))
- [x] Choose a final project name and what sets it apart: `proton-mail-mcp`, published to npm as `@biferdou/proton-mail-mcp` (safe sending, solid search and threads, one-click install)
- [x] Create the GitHub repo: MIT license, README, `.gitignore`
- [x] `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1; reports go to the maintainers through GitHub)
- [x] Scaffold TypeScript (`tsc`), `vitest`, ESLint and Prettier, GitHub Actions CI
- [x] Config loading with zod and clear error messages
- [x] Connect to Bridge over IMAP with certificate checking. A `list_folders` tool works in Claude Desktop
- [x] One-click Claude Desktop extension (`.mcpb`), with Bridge's certificate trusted on first use (brought forward from Milestone 5)

**Done when:** Claude Desktop lists your Proton folders.

## Milestone 1: Read and search (v0.1.0)

- [x] `search_messages` with filters and paging
- [x] `get_message` with HTML-to-text cleanup and trimming
- [x] `get_thread` built from References headers
- [x] `get_attachment` (text extract or save to a folder)
- [x] Stable message IDs that survive moves
- [x] Mark untrusted email content in tool output
- [x] Integration tests against GreenMail in Docker

**Done when:** "Summarize my unread mail from this week" works well.

## Milestone 2: Organize (v0.2.0)

- [x] `mark_messages`, `move_messages` (archive, trash)
- [x] `apply_labels`, `remove_labels`, `create_label`, `create_folder`
- [x] Tool annotations (read-only and destructive hints) on every tool (keep it up for each new one)

**Done when:** "Label every invoice from last month and archive them" works.

## Milestone 3: Write and send (v0.3.0)

- [x] `create_draft` for new mail, replies, and forwards, with correct threading headers
- [x] `send_message` over SMTP, off by default
- [x] Recipient allow list and local send log
- [x] Attachments on outgoing mail from local files (only from allowed folders)

**Done when:** Claude drafts a reply, you approve it, and it is sent and appears in the thread.

## Milestone 4: Contacts and calendar, experimental (v0.4.0)

- [x] Contact index built from mail headers. `search_contacts`
- [x] Read `.ics` invites from mail. `list_calendar_events`
- [x] Optional calendar share links from config (`PROTON_MCP_CALENDAR_URLS`, https only)
- [x] Document the limits clearly in the README

**Done when:** "Who is Sara's email address?" and "What's on my calendar next week?" give useful answers within these limits.

## Milestone 5: Public release (v1.0.0)

Everything that can be done inside the repository is done. The unticked items need the owner: an npm account, real machines or the public internet. Do not tick them until they have actually happened.

Done in the repository:

- [x] README: what it does, every tool, Bridge setup, install via `.mcpb` and via `npx` (config example), sending and the allow list, attachment folders, contacts and calendar limits, example prompts, troubleshooting taken from the real error messages
- [x] `SECURITY.md` (how credentials, TLS, untrusted content, sending and files are handled; private vulnerability reporting through GitHub), `CONTRIBUTING.md` (setup, checks, tests, GreenMail, conventions, adding a tool, releasing)
- [x] Package the `.mcpb` Claude Desktop extension and attach it to GitHub releases (release workflow runs on a `v*` tag, after the checks pass)
- [x] Release workflow publishes the npm package with provenance after the checks pass (needs the `NPM_TOKEN` secret or trusted publishing, see CONTRIBUTING.md)
- [x] Package contents checked in CI: compiled JavaScript, README, SECURITY.md and LICENSE only; the `bin` entry has its shebang
- [x] One Node.js floor everywhere: 20.19 in `engines`, `manifest.json` and the esbuild target (see the comment in `scripts/build-mcpb.mjs`); CI starts the bundle on Node 20.19.0

Needs the owner:

- [ ] Screenshots of the Bridge setup and of the extension in Claude Desktop for the README (none exist in the repository, so the README does not reference any)
- [ ] Test on macOS, Windows, and Linux with a real Proton account and Bridge. Automated tests run on all three systems in CI, but only with fakes and GreenMail
- [ ] Set up npm publishing: add the `NPM_TOKEN` secret (or configure trusted publishing after the first publish)
- [ ] Bump the version to 1.0.0 in `package.json`, `manifest.json` and `src/version.ts`, update the README status line, and push the tag `v1.0.0`
- [ ] Publish to npm (the workflow does it on the tag; this ticks when the package is live and `npx @biferdou/proton-mail-mcp` works)
- [ ] List it on MCP directories (the official MCP registry and others)
- [ ] Short launch post (for example, on r/ProtonMail and r/ClaudeAI)

## Later ideas

- Migrate to MCP SDK v2 once it is stable
- Watch for new mail with IMAP IDLE and send MCP notifications
- Calendar event creation and real contacts if Proton releases CalDAV, CardDAV, or an official API
- Opt-in support for more than one Bridge account
- Optional HTTP transport for people who want to self-host

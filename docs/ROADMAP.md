# ROADMAP

Release plan for the Proton Mail MCP server (working name: `proton-mail-mcp`). Each milestone ends with something usable in Claude Desktop.

## Milestone 0: Scope and setup (v0.0.x)

- [ ] Review the existing Proton MCP servers (proton-bridge-mcp, protonmail-mcp, proton-mail-mcp-server, and others). Write down what they do well and where they fall short.
- [ ] Choose a final project name and what sets it apart (likely: safe sending, solid search and threads, one-click install)
- [ ] Create the GitHub repo: MIT license, README stub, `.gitignore`, `CODE_OF_CONDUCT.md`
- [ ] Scaffold TypeScript, `tsup`, `vitest`, ESLint and Prettier, GitHub Actions CI
- [ ] Config loading with zod and clear error messages
- [ ] Connect to Bridge over IMAP with certificate checking. A `list_folders` tool works in Claude Desktop

**Done when:** Claude Desktop lists your Proton folders.

## Milestone 1: Read and search (v0.1.0)

- [ ] `search_messages` with filters and paging
- [ ] `get_message` with HTML-to-text cleanup and trimming
- [ ] `get_thread` built from References headers
- [ ] `get_attachment` (text extract or save to a folder)
- [ ] Stable message IDs that survive moves
- [ ] Mark untrusted email content in tool output
- [ ] Integration tests against GreenMail in Docker

**Done when:** "Summarize my unread mail from this week" works well.

## Milestone 2: Organize (v0.2.0)

- [ ] `mark_messages`, `move_messages` (archive, trash)
- [ ] `apply_labels`, `remove_labels`, `create_label`, `create_folder`
- [ ] Tool annotations (read-only and destructive hints) on every tool

**Done when:** "Label every invoice from last month and archive them" works.

## Milestone 3: Write and send (v0.3.0)

- [ ] `create_draft` for new mail, replies, and forwards, with correct threading headers
- [ ] `send_message` over SMTP, off by default
- [ ] Recipient allow list and local send log
- [ ] Attachments on outgoing mail from local files

**Done when:** Claude drafts a reply, you approve it, and it is sent and appears in the thread.

## Milestone 4: Contacts and calendar, experimental (v0.4.0)

- [ ] Contact index built from mail headers. `search_contacts`
- [ ] Read `.ics` invites from mail. `list_calendar_events`
- [ ] Optional calendar share links from config
- [ ] Document the limits clearly in the README

**Done when:** "Who is Sara's email address?" and "What's on my calendar next week?" give useful answers within these limits.

## Milestone 5: Public release (v1.0.0)

- [ ] README: what it does, Bridge setup with screenshots, install via `.mcpb` and via `npx`, example prompts
- [ ] `SECURITY.md` (how credentials are handled, how to report issues) and `CONTRIBUTING.md`
- [ ] Test on macOS, Windows, and Linux
- [ ] Package the `.mcpb` Claude Desktop extension and attach it to GitHub releases
- [ ] Publish to npm and automate releases from git tags
- [ ] List it on MCP directories (the official MCP registry and others)
- [ ] Short launch post (for example, on r/ProtonMail and r/ClaudeAI)

## Later ideas

- Migrate to MCP SDK v2 once it is stable
- Watch for new mail with IMAP IDLE and send MCP notifications
- Calendar event creation and real contacts if Proton releases CalDAV, CardDAV, or an official API
- Opt-in support for more than one Bridge account
- Optional HTTP transport for people who want to self-host

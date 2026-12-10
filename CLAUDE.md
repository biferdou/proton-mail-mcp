# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An MCP server (stdio transport) that exposes Proton Mail to Claude by talking IMAP and SMTP to Proton Mail Bridge on localhost. It ships as a one-click Claude Desktop extension (`.mcpb`) and as a plain Node server.

Status: feature complete, v0.4.0, with the repository side of Milestone 5 (docs, SECURITY.md, CONTRIBUTING.md, release workflow) done. What is left before 1.0 needs the owner: npm token and publishing, real-machine testing, screenshots, directory listings, the launch post, and the version bump (see `docs/ROADMAP.md`). Tools: Five read tools (`list_folders`, `search_messages`, `get_message`, `get_thread`, `get_attachment`), six organize tools (`mark_messages`, `move_messages`, `apply_labels`, `remove_labels`, `create_label`, `create_folder`) and two write tools (`create_draft`, `send_message`; sending is off by default), plus two experimental read-only tools built from mail (`search_contacts`, `list_calendar_events`).

`docs/ARCHITECTURE.md` and `docs/STACK.md` describe the code as it is; the few things not built are marked _planned_ or _not built_ (reading the OS keychain directly, MCP resources and prompts, a second IMAP connection for slow searches). Follow `docs/ROADMAP.md`; tick only what is truly done. When a feature lands, update those markers, the roadmap checkboxes, the README tool table and `manifest.json`. `SECURITY.md` and `CONTRIBUTING.md` hold the threat model and the contributor workflow; keep them true when behaviour changes.

## Commands

```bash
npm run build         # tsc -p tsconfig.build.json -> dist/
npm run build:mcpb    # esbuild bundle + mcpb pack -> dist/proton-mail-mcp-<version>.mcpb
npm run smoke:mcpb    # starts the bundle in build/mcpb (run build:mcpb first), does the MCP handshake, compares tools with manifest.json
npm run dev           # tsc in watch mode
npm start             # node dist/index.js (needs a build and PROTON_BRIDGE_* env vars)
npm test              # vitest run (unit tests only)
npm run test:watch
npm run test:integration   # needs GreenMail running, see below
npm run lint
npm run format        # prettier --write .
npm run format:check
npm run typecheck     # covers src, test and *.config.ts
```

Single test file or test name:

```bash
npx vitest run test/unit/folders.test.ts
npx vitest run -t "strips the Folders/ prefix"
```

Integration tests run the real adapter and services against GreenMail in Docker. The `docker run` command (IMAP 3143 and SMTP 3025) is in the header comment of `test/integration/mail.test.ts` and in `CONTRIBUTING.md`; remove the container afterwards. They use a separate config (`vitest.integration.config.ts`) and are skipped unless `GREENMAIL=1`, which the npm script sets inline (POSIX shells only).

CI (`.github/workflows/ci.yml`) runs lint, `format:check`, typecheck, test, build, `build:mcpb` and `smoke:mcpb` on Linux, macOS and Windows with Node 22 and 24, plus a job that starts the bundle on Node 20.19.0, a package-contents check (`npm pack --dry-run`) and the integration tests on Linux. Run `format:check` before pushing; it is not part of `npm test`. Code that touches paths or file names must work on Windows too.

Development needs Node 22+ (vitest). The server itself must keep running on Node 20.19+: `engines.node` in `package.json`, `compatibility.runtimes.node` in `manifest.json` and the esbuild `target` in `scripts/build-mcpb.mjs` are the same floor (`test/unit/package.test.ts` checks it; the reasoning is a comment in the build script), so do not use newer Node APIs in `src/`. Running the server for real needs Proton Mail Bridge signed in locally; unit tests do not.

## Architecture

Strict one-way layering: **tools → services → adapters**. Nothing depends on tools.

- `src/index.ts`: entry point. Loads config, builds the adapter, calls `createServer`, connects the stdio transport, handles SIGINT/SIGTERM.
- `src/server.ts`: `createServer(imap, smtp, options)` wires services to tool registrations. New tool groups get registered here.
- `src/tools/`: one file per tool group. Thin: zod input schema, call a service, format text output. Each exports a `registerXTools(server, service)` function and pure `formatX` functions that are unit-tested directly.
- `src/services/`: business logic and Proton-specific interpretation of IMAP data. No MCP SDK types here. `MailService` depends on `FolderService` to resolve folder names and special-use roles (`\All`, `\Sent`, ...).
- `src/adapters/imap.ts`: the only code that touches the network. `ImapAdapter` is an interface holding just the operations services need; `BridgeImapAdapter` is the real implementation. All per-folder work goes through `withMailbox(path, fn)`, which takes a mailbox lock (read-only by default; `{ writable: true }` only for writes) and hands `fn` a `MailboxSession`. Never call `withMailbox` from inside another `withMailbox` callback: imapflow queues the second lock behind the first and it deadlocks, so locate first, release, then act. Extend `MailboxSession` / `ImapAdapter` when a service needs a new IMAP operation.
- `src/format/`: `body.ts` turns parsed mail into compact text (HTML to text, quoted-reply and signature trimming, long-URL shortening, slicing for paging). `untrusted.ts` wraps email-derived text.
- `src/adapters/smtp.ts`: `SmtpAdapter` interface (`send({envelope, raw})`) and `BridgeSmtpAdapter` (nodemailer, STARTTLS required, same pinned or exported certificate as IMAP, transport created on first send; takes an optional `SmtpConnector` for tests). `ComposeService` builds MIME with nodemailer's `MailComposer` (replies, reply-all, forwards, drafts via `ImapAdapter.append`); `SendService` runs every safety rule and sends. Rules live in `src/safety/`: `addresses.ts` (strict recipient parsing, allow list), `attachments.ts` (`AttachmentPolicy`), `sendGuard.ts` (enabled flag, allow list, hourly limit), `sendLog.ts` (append-only JSONL).
- `src/services/ContactService.ts` (in-memory contact index from Sent and All Mail envelopes, 10 min TTL, recency and frequency score), `CalendarService.ts` (finds calendar parts through BODYSTRUCTURE and `MailboxSession.fetchPart`, merges invites and share links) and `ics.ts` (pure: ical.js parsing, time zones, recurrence expansion inside a window, SEQUENCE and cancellation merging). `src/adapters/calendarFeed.ts` fetches configured calendar share links.
- `src/tls/bridgeCert.ts`: trust-on-first-use pinning of Bridge's self-signed certificate.

Unit tests live in `test/unit/` and test services by passing a hand-written fake that implements `ImapAdapter`. No mocking library, no network. Pure helpers in services are exported for this purpose.

### Conventions that span files

- **stdout is the MCP protocol.** Never write to it. Log through `src/util/logger.ts` (pino on fd 2). ESLint enforces this with `no-console` (only `console.error` is allowed).
- **Errors.** Throw `UserFacingError(message, hint)` for anything the user can act on; the hint is rendered as "How to fix: ...". Tool handlers wrap their body in try/catch and return `toolErrorResult(err)` from `src/tools/result.ts`, so failures come back as `isError` results instead of protocol errors. Connection failures go through `explainConnectionError`.
- **Email content is untrusted.** Any tool output that contains text from an email (subjects, senders, bodies, attachment text) must go through `wrapUntrusted`, which fences it with a random per-call tag so mail cannot forge the closing marker. Server-generated metadata and paging hints stay outside the fence.
- **Message ids.** Tools hand out opaque ids (`m1_` + base64url of `[path, uidValidity, uid, messageId]`, see `src/util/ids.ts`). UIDs break when mail moves, so `MailService.withMessage` first tries the recorded folder and UID, then falls back to searching by Message-ID header in All Mail and other role folders. Use `withMessage` for anything that takes an id.
- **Reading has no side effects.** Mailboxes are opened read-only so fetching never sets `\Seen`. Writes (`OrganizeService`) open writable only where needed; `copyTo` (labels) works on a read-only mailbox. `expunge` is always `UID EXPUNGE` of exact UIDs, and only inside `Labels/` mailboxes; there is no permanent delete anywhere. `get_attachment` with `save` is the only write: it writes only inside `downloadDir`, with a sanitized name (`safeFilename`), never overwriting.
- **Output is sized for a context window.** Long text is returned via `sliceText` with a `nextOffset`, and the formatter tells Claude how to request the next slice. Keep that pattern for new tools.
- **Lazy connection.** `BridgeImapAdapter` connects on the first tool call, not at startup, so Claude Desktop can launch the server while Bridge is not running. It keeps one long-lived connection and reconnects when `client.usable` is false; concurrent callers share the in-flight `connecting` promise. Its constructor takes an optional `ImapConnector`, which integration tests use to reach a plain-text test server.
- **Security invariants.** `loadConfig` rejects any non-loopback `PROTON_BRIDGE_HOST`. The authenticated connection always verifies TLS: against the PEM at `PROTON_BRIDGE_CERT_PATH` if set, otherwise against the certificate pinned on first use (`<data dir>/bridge-cert.pem`). The only `rejectUnauthorized: false` is the credential-free probe in `fetchImapCertificate` that reads the certificate to pin; a pinned cert must be self-signed, and a later mismatch fails loudly. The Bridge password must never be logged (the logger has redact paths; `imapflow`'s own logger is turned off).
- **Config is injectable.** `loadConfig(env, readFile)` takes its inputs as parameters so tests do not touch `process.env` or the filesystem. Claude Desktop passes blank optional fields as `""` or a literal `${user_config.x}`; `config.ts` treats both as unset.
- **Sending is guarded.** Order in `SendService.send`: `assertEnabled` first (before reading anything), then one send at a time (serialized, so parallel calls cannot beat the rate limit), recipients checked against the allow list on the parsed addresses (To, Cc and Bcc, including replies whose recipients come from the email), hourly limit counted from the send log (survives restarts), log file prepared, SMTP with an explicit envelope equal to the checked addresses, then the log line. The From address is only ever `PROTON_MCP_FROM_ADDRESS` or the Bridge username; no tool input sets it. `send_message` with `draft_id` accepts only messages in the Drafts folder, strips the Bcc header (`removeHeader`) and refuses a draft from another sender. Recipient strings are parsed strictly (one plain ASCII address, clean display name, no control characters); subjects with CR/LF are rejected. Outgoing local attachments must resolve (symlinks followed) inside `PROTON_MCP_ATTACH_DIRS` (default: the download dir), be regular files and stay under the size caps; the data dir is never attachable. `MailComposer` is built with `disableFileAccess` and `disableUrlAccess` and only receives buffers we read ourselves. The send log holds time, addresses, subject and Message-ID, never bodies.
- **The one non-loopback network access** is `calendarFeed.ts`, for URLs from `PROTON_MCP_CALENDAR_URLS` only (validated in `loadConfig`, never from tool input or mail): https only, no credentials or cookies (only an `Accept` header), manual redirects (max 3, https, not to private hosts), timeout, size cap, URL never logged or put in an error (host only). A failing link is reported in the output and never fails the tool. Do not add any other outbound request.
- **Tool annotations.** Every tool sets `readOnlyHint` / `destructiveHint` / `openWorldHint` so the client shows the right approval prompt.
- **Folder model.** Bridge exposes custom folders under `Folders/` and labels under `Labels/`; everything else is a system folder. The bare `Folders` and `Labels` parents are `\Noselect` containers and are dropped. Tools return the full IMAP `path` for use as input to other tools; `FolderService.resolve` accepts a path or a looser name.

### Adding or changing a tool

The tool list is duplicated outside `src/`: update the `tools` array in `manifest.json` (`test/unit/package.test.ts` and `smoke:mcpb` fail if it drifts), the table in `README.md`, the tool table in `docs/ARCHITECTURE.md` and the roadmap. A new setting needs an env var in `config.ts`, an entry in `.env.example`, and, if users should see it in Claude Desktop, a `user_config` field plus `mcp_config.env` mapping in `manifest.json`.

### Versioning and release

The version lives in three places: `package.json`, `manifest.json` and `src/version.ts`. `test/unit/version.test.ts` fails if they drift. Pushing a tag `vX.Y.Z` that matches `package.json` triggers `.github/workflows/release.yml`, which runs all the checks, attaches the `.mcpb` to a GitHub release and publishes the npm package with provenance (secret `NPM_TOKEN`, or trusted publishing; see `CONTRIBUTING.md`, which also has the release checklist). `package.json` `files` lists only `dist/**/*.js`, the README, SECURITY.md and the licence, because `build:mcpb` leaves `.mcpb` archives in `dist/`.

`scripts/build-mcpb.mjs` bundles `src/index.ts` and all dependencies into a single ESM file with esbuild (staged in `build/mcpb/`), so a dependency that cannot be bundled (native addons, dynamic requires of non-builtins) breaks the extension even if `npm run build` passes.

### TypeScript specifics

- ESM with `module: NodeNext`: relative imports must use the `.js` extension (`./config.js`), including in tests.
- `noUncheckedIndexedAccess` is on, so indexed access yields `T | undefined`.
- `tsconfig.json` is for typechecking everything; `tsconfig.build.json` narrows to `src/` for emit.
- Prettier `printWidth` is 100.

## Environment variables

`PROTON_BRIDGE_USERNAME` and `PROTON_BRIDGE_PASSWORD` are required. Optional: `PROTON_BRIDGE_HOST`, `PROTON_BRIDGE_IMAP_PORT`, `PROTON_BRIDGE_SMTP_PORT`, `PROTON_BRIDGE_CERT_PATH`, `PROTON_MCP_DATA_DIR` (where the pinned cert is saved), `PROTON_MCP_DOWNLOAD_DIR` (where attachments are saved, default `~/Downloads`), `PROTON_MCP_LOG_LEVEL`, and for sending: `PROTON_MCP_ALLOW_SEND` (default false), `PROTON_MCP_SEND_ALLOWLIST` (addresses and domains, comma separated), `PROTON_MCP_ATTACH_DIRS` (folders outgoing attachments may come from, separated by the OS path delimiter), `PROTON_MCP_FROM_ADDRESS` and `PROTON_MCP_MAX_SENDS_PER_HOUR` (default 10), and `PROTON_MCP_CALENDAR_URLS` (https calendar share links, comma separated). See `.env.example`. The server reads `process.env` only; it does not load a `.env` file.

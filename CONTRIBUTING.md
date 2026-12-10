# Contributing

Thanks for helping. This is a small project with a few firm rules, mostly about safety, because the server can read and send someone's email. Please read [SECURITY.md](SECURITY.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before a larger change, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

For security problems, do not open a public issue; see [SECURITY.md](SECURITY.md).

## Setup

You need Node.js 22 or newer (the test runner, vitest, requires it; the server itself runs on 20.19+, see below) and npm. You do **not** need a Proton account or Bridge to develop: the tests use fakes and a local test mail server.

```bash
git clone https://github.com/biferdou/proton-mail-mcp.git
cd proton-mail-mcp
npm install
```

To try the server for real you need Proton Mail Bridge signed in on your computer; see the README. Never put real credentials in the repository. `.env.example` documents every setting, but the server does not load `.env` files: pass settings through your MCP client's `env` block or your shell.

## Checks

CI runs all of these on Linux, macOS and Windows with Node 22 and 24. Run them before you push:

```bash
npm run lint           # ESLint
npm run format:check   # Prettier; fix with npm run format
npm run typecheck      # src, test and *.config.ts
npm test               # unit tests
npm run build          # tsc -> dist/
npm run build:mcpb     # esbuild bundle + dist/proton-mail-mcp-<version>.mcpb
npm run smoke:mcpb     # starts the bundle, does the MCP handshake, compares tools with manifest.json
```

`format:check` is not part of `npm test`, so it is easy to forget.

### Node.js versions

The package supports Node.js 20.19 and newer (`engines` in `package.json`, `compatibility.runtimes.node` in `manifest.json`, and the esbuild target in `scripts/build-mcpb.mjs`; `test/unit/package.test.ts` keeps the three equal). 20.19 is the oldest version all dependencies accept, and Claude Desktop runs the extension with its own built-in Node.js, whose version the MCPB documentation does not state. CI builds the bundle and starts it on Node 20.19.0 (`oldest-node` job) to catch use of newer features. Do not use APIs newer than Node 20.19 in `src/`. Development tooling (vitest, ESLint) needs Node 22+.

## Tests

- **Unit tests** (`test/unit/`, `npm test`): services and formatters are tested through hand-written fakes that implement the adapter interfaces (`test/unit/fakeImap.ts`, `fakeSmtp.ts`, `writeFixture.ts`). There is no mocking library and no network. Run one file with `npx vitest run test/unit/folders.test.ts` or one test with `npx vitest run -t "name"`.
- **Integration tests** (`test/integration/`, `npm run test:integration`): the real IMAP and SMTP adapters and services against [GreenMail](https://greenmail-mail-test.github.io/greenmail/) in Docker. GreenMail has no STARTTLS and does not file sent mail, so these tests prove the protocol and message handling, not Bridge's TLS or its Sent folder. Start it, run the tests, and remove it:

  ```bash
  docker run -d --name greenmail -p 3143:3143 -p 3025:3025 \
    -e GREENMAIL_OPTS='-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=test:secret@localhost -Dgreenmail.users.login=email' \
    greenmail/standalone:2.1.5
  npm run test:integration
  docker rm -f greenmail
  ```

  IMAP is on port 3143 and SMTP on 3025. The tests use the account `test@localhost` (password `secret`) and empty it before each test. `GREENMAIL_HOST`, `GREENMAIL_IMAP_PORT` and `GREENMAIL_SMTP_PORT` override the defaults. CI runs them in the `integration` job.

- Please add tests with every change. A bug fix starts with a test that fails.

## Conventions

The full architecture notes are in [CLAUDE.md](CLAUDE.md) (written for AI coding assistants, and accurate for people too) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The short version:

- **Layers:** `tools` call `services`, `services` call `adapters`. Nothing depends on tools. Services have no MCP SDK types. Only `src/adapters/` and `src/tls/` touch the network. Extend the `ImapAdapter` or `SmtpAdapter` interface when a service needs a new operation and return plain data, not `imapflow` types.
- **stdout is the MCP protocol.** Never write to it. Log through `src/util/logger.ts` (stderr). ESLint enforces `no-console` (only `console.error` is allowed).
- **Errors:** throw `UserFacingError(message, hint)` for anything the user can act on; tool handlers wrap their body in try/catch and return `toolErrorResult(err)`. Write the message so a non-technical person can act on it.
- **Untrusted content:** everything that comes from an email goes through `wrapUntrusted` before it is returned.
- **Message ids** are opaque and survive moves: resolve them with `MailService.withMessage`, never by hand-decoding in a tool.
- **Tool annotations:** every tool sets `readOnlyHint`/`destructiveHint` (and `openWorldHint`, `idempotentHint` where they apply), so clients show the right approval prompt.
- **Small tool set, compact output.** Tool descriptions are read by the model: be precise, and say what the tool does not do. Output is for a model's context window, not for a screen.
- **Security invariants** (do not weaken without discussion): loopback-only Bridge host, TLS verification never disabled, the Bridge password never logged, sending off by default, attachments only from allowed folders, no permanent deletion.
- **TypeScript:** ESM with `module: NodeNext`, so relative imports use the `.js` extension, in tests too. `noUncheckedIndexedAccess` is on. Prettier with `printWidth` 100. Write paths with `node:path` and think about Windows (drive letters, backslashes, case-insensitive paths); CI runs on Windows.
- **Version:** `src/version.ts` repeats the version from `package.json` and `manifest.json`; a unit test fails if they differ.
- **Dependencies:** they must bundle with esbuild (`npm run build:mcpb` proves it). Avoid native add-ons. Prefer not adding one at all.

## Adding a tool

1. **Adapter** (only if needed): add the operation to the `ImapAdapter` interface in `src/adapters/imap.ts` (or `SmtpAdapter`), implement it in the Bridge adapter, and in the fakes under `test/unit/`.
2. **Service**: put the logic in a class in `src/services/` (a new file, or an existing service if it fits). It validates its inputs and throws `UserFacingError` with a hint.
3. **Tool**: in `src/tools/<group>.ts` export a pure `formatX(result)` function and `registerXTools(server, service)`. Use `server.registerTool(name, { title, description, inputSchema, annotations }, handler)` with a `zod` input shape, `.describe()` on every parameter, annotations that are true, and a handler that catches errors with `toolErrorResult`.
4. **Wire it** in `src/server.ts` (`createServer`).
5. **Tests**: unit tests for the service (with the fakes) and for `formatX`; an integration test if it uses a new IMAP or SMTP behaviour.
6. **Docs and metadata**: add the tool to the `tools` array in `manifest.json` (`test/unit/package.test.ts` and `npm run smoke:mcpb` fail if it is missing), the tool table in `README.md`, the table in `docs/ARCHITECTURE.md`, and tick or add the item in `docs/ROADMAP.md`. If it has settings, add them to `src/config.ts`, `.env.example`, `manifest.json` (`user_config` and `mcp_config.env`), the README settings table and the architecture configuration table.

## Pull requests

- Keep a change focused, and explain the why in the description.
- All checks above must pass.
- Commit messages: a short imperative summary, for example `fix: keep drive-like prefixes when cleaning attachment names`.
- Update the docs that the change makes wrong. Do not tick roadmap items that are not done.

## Releasing

For maintainers. A release is made by pushing a version tag; do not publish by hand.

1. Bump the version in `package.json`, `manifest.json` and `src/version.ts`, then run `npm install` so `package-lock.json` follows. Update `README.md` (status line) and `docs/ROADMAP.md`.
2. Run all the checks, and the integration tests with GreenMail.
3. Run `npm pack --dry-run` and check the file list: `dist/**/*.js`, `README.md`, `SECURITY.md`, `LICENSE` and `package.json` only. No `.mcpb` files, source maps or tests. (CI's `package` job checks this too.)
4. Commit, then tag and push: `git tag v1.0.0 && git push origin main v1.0.0`. The tag must equal `v` plus the version in `package.json`, or the workflow stops.
5. `.github/workflows/release.yml` then runs every check again, attaches the `.mcpb` to a GitHub release (a tag with a dash, such as `v1.1.0-rc.1`, is marked as a pre-release), and publishes the npm package with provenance (a dash tag is published under the `next` dist-tag, not `latest`).

**npm authentication.** The publish job needs one of:

- the repository secret **`NPM_TOKEN`**: an npm automation access token (or a granular token with publish rights to `@biferdou/proton-mail-mcp`), added under **Settings > Secrets and variables > Actions**. This is what the workflow uses today, and the only option for the very first publish, because a package must exist before npm lets you attach a trusted publisher to it; or
- **trusted publishing** (OpenID Connect, no stored token): on npmjs.com open the package, **Settings > Trusted Publisher**, and register this repository and the workflow file `release.yml`. Then remove the `NODE_AUTH_TOKEN` line from the publish step and the `NPM_TOKEN` secret. It needs npm 11.5.1 or newer on the runner, so add `npm install -g npm@latest` before the publish step. The job already has `id-token: write`.

The scope `@biferdou` must be owned by the publishing account, and the package is public (`publishConfig.access`).

Things only the maintainer can do: creating the npm token or trusted publisher, publishing, submitting the server to MCP directories, announcements, and testing on real macOS, Windows and Linux machines with a real Bridge.

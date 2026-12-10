import { rm } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../../src/server.js";
import { FakeImap } from "./fakeImap.js";
import { FakeSmtp } from "./fakeSmtp.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function connect(allow: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "pmm-srv-"));
  dirs.push(dir);
  const imap = new FakeImap();
  imap.addBox("INBOX", "\\Inbox");
  imap.addBox("Drafts", "\\Drafts");
  const smtp = new FakeSmtp();
  const server = createServer(imap, smtp, {
    downloadDir: join(dir, "dl"),
    dataDir: join(dir, "data"),
    attachDirs: [join(dir, "dl")],
    username: "me@proton.me",
    send: {
      allow,
      allowlist: [],
      maxPerHour: 10,
      fromAddress: "me@proton.me",
      logPath: join(dir, "data", "send-log.jsonl"),
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, smtp, imap };
}

describe("write tools over MCP", () => {
  it("annotates send_message as destructive and open-world, create_draft as not", async () => {
    const { client } = await connect(false);
    const tools = (await client.listTools()).tools;
    const send = tools.find((t) => t.name === "send_message");
    const draft = tools.find((t) => t.name === "create_draft");
    expect(send?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(draft?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(Object.keys(send!.inputSchema.properties ?? {})).not.toContain("from");
    expect(Object.keys(draft!.inputSchema.properties ?? {})).not.toContain("from");
  });

  it("with sending off: create_draft works, send_message explains how to enable it", async () => {
    const { client, smtp, imap } = await connect(false);
    const args = { to: ["a@b.com"], subject: "Hi", body: "text" };
    const d = await client.callTool({ name: "create_draft", arguments: args });
    expect(d.isError).toBeFalsy();
    expect(imap.boxes.get("Drafts")!.messages).toHaveLength(1);
    const s = await client.callTool({ name: "send_message", arguments: args });
    expect(s.isError).toBe(true);
    const text = (s.content as { text: string }[])[0]!.text;
    expect(text).toContain("PROTON_MCP_ALLOW_SEND=true");
    expect(smtp.sent).toEqual([]);
  });

  it("with sending on, send_message sends", async () => {
    const { client, smtp } = await connect(true);
    const r = await client.callTool({
      name: "send_message",
      arguments: { to: ["a@b.com"], subject: "Hi", body: "text" },
    });
    expect(r.isError).toBeFalsy();
    expect(smtp.sent).toHaveLength(1);
  });
});

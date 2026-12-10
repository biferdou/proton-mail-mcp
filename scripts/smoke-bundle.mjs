// Starts the bundled extension server (build/mcpb/server/index.js) with the Node.js that
// runs this script, performs the MCP handshake and lists the tools. CI runs it on the oldest
// supported Node.js (see "Node.js versions" in CONTRIBUTING.md). It never connects to Bridge:
// the server connects lazily, and no tool is called.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "build", "mcpb", "server", "index.js");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));

const child = spawn(process.execPath, [entry], {
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    PATH: process.env.PATH,
    PROTON_BRIDGE_USERNAME: "smoke@example.invalid",
    PROTON_BRIDGE_PASSWORD: "unused",
  },
});

const fail = (message) => {
  console.error(`smoke test failed: ${message}`);
  child.kill();
  process.exit(1);
};
const timer = setTimeout(() => fail("no answer within 20 seconds"), 20_000);

const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(`stdout carried something that is not JSON-RPC: ${line.slice(0, 80)}`);
    }
    if (message.id === 1) {
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    } else if (message.id === 2) {
      const names = message.result.tools.map((t) => t.name).sort();
      const expected = manifest.tools.map((t) => t.name).sort();
      if (JSON.stringify(names) !== JSON.stringify(expected)) {
        return fail(
          `tools differ from manifest.json.\n  server:   ${names}\n  manifest: ${expected}`,
        );
      }
      clearTimeout(timer);
      console.error(`ok: Node ${process.version}, ${names.length} tools match manifest.json`);
      child.kill();
      process.exit(0);
    }
  }
});
child.on("exit", (code) => code && fail(`server exited with code ${code}`));

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  },
});

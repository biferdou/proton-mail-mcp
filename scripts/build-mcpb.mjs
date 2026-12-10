// Builds the Claude Desktop extension: dist/proton-mail-mcp-<version>.mcpb
//
// The server and all its dependencies are bundled into one file with esbuild,
// so the .mcpb is small and needs no node_modules. Claude Desktop runs it with
// its built-in Node.js, so users install nothing else.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stage = join(root, "build", "mcpb");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));

if (manifest.version !== pkg.version) {
  console.error(
    `manifest.json version ${manifest.version} does not match package.json ${pkg.version}`,
  );
  process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "server"), { recursive: true });

await build({
  entryPoints: [join(root, "src", "index.ts")],
  outfile: join(stage, "server", "index.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: false,
  legalComments: "external",
  // Some dependencies are CommonJS and call require() for Node built-ins.
  banner: {
    js: 'import { createRequire as __pmmCreateRequire } from "node:module"; const require = __pmmCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});

writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
copyFileSync(join(root, "assets", "icon.png"), join(stage, "icon.png"));
copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
copyFileSync(join(root, "README.md"), join(stage, "README.md"));

const out = join(root, "dist", `proton-mail-mcp-${pkg.version}.mcpb`);
mkdirSync(dirname(out), { recursive: true });
const mcpb = join(root, "node_modules", ".bin", process.platform === "win32" ? "mcpb.cmd" : "mcpb");
const run = (args) =>
  execFileSync(mcpb, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
run(["validate", join(stage, "manifest.json")]);
run(["pack", stage, out]);
console.error(`\nBuilt ${out}`);

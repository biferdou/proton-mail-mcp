import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

describe("package metadata", () => {
  const pkg = json("package.json") as {
    engines: { node: string };
    files: string[];
    bin: Record<string, string>;
    publishConfig: Record<string, unknown>;
  };
  const manifest = json("manifest.json") as {
    compatibility: { runtimes: { node: string } };
    tools: { name: string }[];
  };

  it("declares the same Node.js floor in package.json, manifest.json and the esbuild target", () => {
    const floor = /(\d+\.\d+\.\d+)/.exec(String(pkg.engines.node))?.[1];
    expect(floor).toBeDefined();
    expect(pkg.engines.node).toBe(`>=${floor}`);
    expect(manifest.compatibility.runtimes.node).toBe(`>=${floor}`);
    const major = floor!.split(".")[0];
    expect(read("scripts/build-mcpb.mjs")).toContain(`target: "node${major}"`);
  });

  it("lists every registered tool in the manifest exactly once", () => {
    const all = ["folders", "mail-read", "organize", "write", "contacts", "calendar"].flatMap(
      (f) => [...read(`src/tools/${f}.ts`).matchAll(/registerTool\(\s*"(\w+)"/g)],
    );
    const names = all.map((m) => m[1]).sort();
    const listed = manifest.tools.map((t) => t.name).sort();
    expect(names.length).toBeGreaterThan(0);
    expect(listed).toEqual(names);
  });

  it("publishes only compiled JavaScript, with a bin that has a shebang", () => {
    expect(pkg.files).toContain("dist/**/*.js");
    expect(pkg.files).not.toContain("dist");
    expect(pkg.bin["proton-mail-mcp"]).toBe("dist/index.js");
    expect(read("src/index.ts").startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(pkg.publishConfig).toMatchObject({ access: "public", provenance: true });
  });

  it("ships the security policy and licence with the package", () => {
    expect(pkg.files).toEqual(expect.arrayContaining(["README.md", "SECURITY.md", "LICENSE"]));
  });
});

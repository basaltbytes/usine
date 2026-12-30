import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("pnpm add saves an exact version with the workspace settings", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "save-exact-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const registry = createServer((_request, response) => {
    const tarball = "http://127.0.0.1/tool-1.2.3.tgz";
    const dist = { tarball, shasum: "0".repeat(40) };
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name: "tool",
        "dist-tags": { latest: "1.2.3" },
        versions: { "1.2.3": { name: "tool", version: "1.2.3", dist } },
        time: { "1.2.3": "2020-01-01T00:00:00.000Z" },
      }),
    );
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => registry.close());

  cpSync(join(root, "pnpm-workspace.yaml"), join(cwd, "pnpm-workspace.yaml"));
  cpSync(join(root, "patches"), join(cwd, "patches"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{ "name": "fixture", "private": true }');
  // `--lockfile-only` downloads no tarball. The fixture doesn't install the packages that
  // `patchedDependencies` names. An empty home keeps the developer's own pnpm settings out.
  await promisify(execFile)(
    "pnpm",
    [
      "add",
      "--workspace-root",
      "--lockfile-only",
      "--config.allow-unused-patches=true",
      `--registry=http://127.0.0.1:${registry.address().port}/`,
      "tool",
    ],
    { cwd, env: { ...process.env, HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd } },
  );
  const { dependencies } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  assert.deepEqual(dependencies, { tool: "1.2.3" });
});

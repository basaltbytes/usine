import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { missingTimingTag } from "./test-tags.mjs";

test("a process test needs a timing tag on the file or a test", () => {
  const file = "child.test.ts";
  const source = 'import { spawn } from "node:child_process";';
  assert.ok(missingTimingTag(file, source));
  assert.ok(missingTimingTag(file, `// @module-tag timming\n${source}`));
  assert.ok(!missingTimingTag(file, `// @module-tag timing\n${source}`));
  assert.ok(!missingTimingTag(file, `${source}\nit("runs", { tags: ["timing"] }, run);`));
});

test("browser files, network imports, Playwright and NodeHttpServer require timing", () => {
  assert.ok(missingTimingTag("ui.browser.test.tsx", ""));
  for (const name of ["node:net", "node:http", "node:https", "playwright"]) {
    assert.ok(missingTimingTag("server.test.mts", `await import('${name}')`));
  }
  assert.ok(missingTimingTag("server.test.ts", "NodeHttpServer.layerTest"));
  assert.ok(!missingTimingTag("unit.test.ts", 'import { join } from "node:path"'));
});

test("Vitest rejects an undeclared tag in a workspace package", (t) => {
  const cwd = fileURLToPath(new URL("../../packages/core/", import.meta.url));
  const folder = mkdtempSync(join(cwd, "strict-tags-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "misspelled.test.ts");
  writeFileSync(file, 'import { it } from "vitest"; it("typo", { tags: ["timming"] }, () => {});');
  const result = spawnSync("node_modules/.bin/vitest", ["run", file], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tag "timming" is not defined/u);
});

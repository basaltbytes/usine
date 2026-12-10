import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const lint = (source) => {
  const probe = join(root, "packages/plugin/src", `plugin-import-probe-${process.pid}.ts`);
  writeFileSync(probe, source, { flag: "wx" });
  try {
    return spawnSync("corepack", ["pnpm", "exec", "oxlint", probe], {
      cwd: root,
      encoding: "utf8",
    });
  } finally {
    rmSync(probe);
  }
};

for (const specifier of [
  "@usine/engine/cursor",
  "@usine/orchestrator/orchestrator",
  "@usine/config/label",
  "@usine/expression/expression-engine",
]) {
  test(`rejects ${specifier} in @usine/plugin`, () => {
    const result = lint(`import "${specifier}";`);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /no-restricted-imports/);
  });
}

test("allows @usine/core in @usine/plugin", () => {
  const result = lint('import "@usine/core/plugin";');
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

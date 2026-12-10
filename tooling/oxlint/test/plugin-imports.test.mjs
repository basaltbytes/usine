import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const probePlugin = `packages/plugin-probe-${process.pid}`;

/**
 * Lints `source` as an `.mjs` file in `folder`, which is created for the probe when it doesn't
 * exist. A package's build compiles no `.mjs` file of its `src` folder.
 */
const lint = (folder, source) => {
  const probe = join(root, folder, `plugin-import-probe-${process.pid}.mjs`);
  const created = mkdirSync(dirname(probe), { recursive: true });
  writeFileSync(probe, source, { flag: "wx" });
  try {
    return spawnSync("corepack", ["pnpm", "exec", "oxlint", probe], {
      cwd: root,
      encoding: "utf8",
    });
  } finally {
    rmSync(created ?? probe, { recursive: true });
  }
};

const rejects = (folder, specifier) => {
  const result = lint(folder, `import "${specifier}";`);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /no-restricted-imports/);
};

const accepts = (folder, specifier) => {
  const result = lint(folder, `import "${specifier}";`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
};

for (const specifier of [
  "@usine/engine/cursor",
  "@usine/orchestrator/orchestrator",
  "@usine/config/label",
  "@usine/expression/expression-engine",
  "@usine/api/needs",
  "@usine/github/polling",
]) {
  test(`rejects ${specifier} in @usine/plugin`, () => rejects("packages/plugin/src", specifier));
}

test("allows @usine/core in @usine/plugin", () =>
  accepts("packages/plugin/src", "@usine/core/plugin"));

for (const specifier of ["@usine/api/needs", "@usine/orchestrator/operator", "@usine/engine"]) {
  test(`rejects ${specifier} in a plugin package`, () => rejects(`${probePlugin}/src`, specifier));
}

for (const specifier of ["@usine/plugin/source", "@usine/core/plugin", "@usine/github/plugin"]) {
  test(`allows ${specifier} in a plugin package`, () => accepts(`${probePlugin}/src`, specifier));
}

test("rejects @usine/plugin in the web client", () => rejects("apps/web/src", "@usine/plugin"));

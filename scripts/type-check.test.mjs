import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { workspacePackages } from "./ci/package-boundaries.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, "scripts/type-check.mjs");

const typeCheck = "node ../../scripts/type-check.mjs";
const defaultCheck = `${typeCheck} -p tsconfig.check.json`;
/** The `check` scripts that differ from `defaultCheck`, by package path. */
const otherChecks = {
  "apps/docs": `astro sync && ${typeCheck} --noEmit`,
  "packages/agents": `node --experimental-strip-types build-worker.mjs && ${defaultCheck} && ${typeCheck} -p tsconfig.conformance.json`,
};

test("every package type-checks through scripts/type-check.mjs", () => {
  const assertNoCompiler = (name, scripts) => {
    for (const [key, command] of Object.entries(scripts)) {
      assert.doesNotMatch(
        command,
        /\b(?:tsc|tsgo)\b|-checkers\b/iu,
        `${name}: run the type check in "${key}" with ${typeCheck}`,
      );
    }
  };
  // The root `prepare` patches the compiler.
  const { prepare: _, ...rootScripts } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ).scripts;
  assertNoCompiler("root", rootScripts);
  for (const { path, manifest } of workspacePackages(root)) {
    // Builds emit with `tsc -b`.
    const { build: _, check, ...scripts } = manifest.scripts ?? {};
    assertNoCompiler(path, scripts);
    if (check === undefined) continue;
    // An exact match, because a command that `check` runs can start the compiler itself.
    assert.equal(
      check,
      otherChecks[path] ?? defaultCheck,
      `${path}: "check" must be the default type check or the command in otherChecks`,
    );
  }
});

test("a change to scripts/type-check.mjs invalidates every cached check", () => {
  // Not through pnpm, which installs and prints to stdout first when a manifest is newer.
  const { tasks } = JSON.parse(
    execFileSync(join(root, "node_modules/.bin/turbo"), ["run", "check", "--dry=json"], {
      cwd: root,
      encoding: "utf8",
    }),
  );
  const checks = tasks.filter(
    ({ task, command }) => task === "check" && command !== "<NONEXISTENT>",
  );
  assert.ok(checks.length > 0, "turbo plans the check of each package");
  for (const { taskId, inputs } of checks) {
    assert.ok("../../scripts/type-check.mjs" in inputs, `${taskId} must hash the script`);
  }
});

test("the type check uses two checkers, emits nothing, and fails on a type error", (t) => {
  // Under node_modules, so that the compiler resolves the repository's TypeScript.
  mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
  const cwd = mkdtempSync(join(root, "node_modules/.cache/type-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const check = (source, ...args) => {
    writeFileSync(join(cwd, "main.ts"), source);
    return spawnSync(process.execPath, [script, "--noEmit", ...args, "main.ts"], {
      cwd,
      encoding: "utf8",
    });
  };
  const failed = check('export const count: number = "one";\n');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /TS2322/u);

  const passed = check(
    "export const count: number = 1;\n",
    "--Checkers",
    "4",
    "--generateTrace",
    "trace",
  );
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  const legend = JSON.parse(readFileSync(join(cwd, "trace/legend.json"), "utf8"));
  assert.equal(new Set(legend.map(({ checkerId }) => checkerId)).size, 2);
  assert.ok(!existsSync(join(cwd, "main.js")), "--noEmit reaches the compiler");
});

test("a compiler that doesn't start or is killed fails the type check", (t) => {
  // A copy of the script resolves the compiler from this folder's node_modules.
  const cwd = mkdtempSync(join(tmpdir(), "type-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const copy = join(cwd, "type-check.mjs");
  copyFileSync(script, copy);
  const compiler = join(cwd, "tsc");
  const tsgo = join(cwd, "node_modules/@effect/tsgo");
  mkdirSync(tsgo, { recursive: true });
  writeFileSync(
    join(tsgo, "package.json"),
    JSON.stringify({ type: "module", exports: { "./lib/getExePath": "./getExePath.js" } }),
  );
  writeFileSync(join(tsgo, "getExePath.js"), `export default () => ${JSON.stringify(compiler)};\n`);
  const check = () => spawnSync(process.execPath, [copy], { cwd, encoding: "utf8" });

  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/u);

  writeFileSync(compiler, "#!/bin/sh\nkill -KILL $$\n", { mode: 0o755 });
  const killed = check();
  assert.equal(killed.status, 137);
  assert.match(killed.stderr, /killed by SIGKILL/u);
});

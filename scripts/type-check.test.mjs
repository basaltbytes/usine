import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

/** A folder under node_modules, so that the compiler resolves the repository's TypeScript. */
const fixture = (t, source) => {
  mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
  const cwd = mkdtempSync(join(root, "node_modules/.cache/type-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "main.ts"), source);
  writeFileSync(
    join(cwd, "tsconfig.check.json"),
    JSON.stringify({ compilerOptions: { noEmit: true }, files: ["main.ts"] }),
  );
  return cwd;
};

test("a type error fails the type check", (t) => {
  const cwd = fixture(t, 'export const count: number = "one";\n');
  const failed = spawnSync(process.execPath, [script, "-p", "tsconfig.check.json"], {
    cwd,
    encoding: "utf8",
  });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /TS2322/u);
});

for (const { name, args } of [
  { name: "a package's check", args: ["-p", "tsconfig.check.json"] },
  { name: "a caller's own number", args: ["--noEmit", "--Checkers", "4", "main.ts"] },
]) {
  test(`the type check uses two checkers and emits nothing with ${name}`, (t) => {
    const cwd = fixture(t, "export const count: number = 1;\n");
    const passed = spawnSync(process.execPath, [script, ...args, "--generateTrace", "trace"], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const legend = JSON.parse(readFileSync(join(cwd, "trace/legend.json"), "utf8"));
    assert.equal(new Set(legend.map(({ checkerId }) => checkerId)).size, 2);
    assert.ok(!existsSync(join(cwd, "main.js")), "the compiler emits nothing");
  });
}

test("a compiler that doesn't start fails the type check", () => {
  // The argument is added inside the process, because it's too long to start any process with.
  const run = `process.argv.push(${JSON.stringify(script)}, "x".repeat(2 ** 21));
    await import(${JSON.stringify(pathToFileURL(script).href)});`;
  const failed = spawnSync(process.execPath, ["--input-type=module", "--eval", run], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /E2BIG/u);
});

test("a killed compiler fails the type check", { timeout: 60_000 }, async (t) => {
  const cwd = fixture(t, "export const count: number = 1;\n");
  // Watch mode keeps the compiler running until the test kills it.
  const wrapper = spawn(process.execPath, [script, "-p", "tsconfig.check.json", "--watch"], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (wrapper.exitCode === null) process.kill(-wrapper.pid, "SIGKILL");
  });
  let stderr = "";
  wrapper.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(wrapper, "close");
  await once(wrapper.stdout, "data");
  const compiler = execFileSync("pgrep", ["-P", String(wrapper.pid)], { encoding: "utf8" });
  process.kill(Number(compiler), "SIGKILL");
  const [status] = await closed;
  assert.equal(status, 137);
  assert.match(stderr, /killed by SIGKILL/u);
});

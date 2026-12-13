import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const gate = fileURLToPath(new URL("./gate.mjs", import.meta.url));
const checks = ["lint", "format:check", "knip", "check"];
const staticScripts = ["name-prefixes", "download-pins", "effect-suppressions"];
const affected =
  "exec turbo run test --concurrency=1 --filter=[origin/main] -- --changed origin/main";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "usine-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "scripts/ci"), { recursive: true });
  for (const name of staticScripts) {
    writeFileSync(join(root, `scripts/ci/${name}.mjs`), `console.log("running ${name}");`);
  }
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/sh
echo "$*" >> calls
echo "running $*"
if [ "$1" = "$FAIL" ]; then
  i=1
  while [ "$i" -le 61 ]; do
    echo "diagnostic $i" >&2
    i=$((i + 1))
  done
  exit 17
fi
`,
    { mode: 0o755 },
  );
  const env = { HOME: root, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", args, { cwd: root, env });
  const write = (directory, content) => {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, "change"), content);
  };
  return {
    git,
    write,
    run: (...args) =>
      spawnSync(process.execPath, [gate, ...args], { cwd: root, env, encoding: "utf8" }),
    env,
    read: (file) => readFileSync(join(root, file), "utf8"),
  };
}

test("a failed check reports its last 60 lines and log, preserves the status and stops", (t) => {
  const project = fixture(t);
  project.env.FAIL = "knip";
  const result = project.run();
  assert.equal(result.status, 17);
  assert.equal(project.read("calls"), "lint\nformat:check\nknip\n");
  const diagnostics = Array.from({ length: 61 }, (_, i) => `diagnostic ${i + 1}`);
  const log = "node_modules/.cache/gate/knip.log";
  assert.equal(project.read(log), `running knip\n${diagnostics.join("\n")}\n`);
  assert.deepEqual(result.stderr.split("\n").slice(0, 60), diagnostics.slice(1));
  assert.ok(result.stderr.includes(log));
  assert.doesNotMatch(result.stdout, /diagnostic/u);
});

test("--static runs the pnpm and repository checks and reports each duration", (t) => {
  const project = fixture(t);
  const result = project.run("--static");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(project.read("calls").trim().split("\n"), checks);
  const lines = result.stdout.trim().split("\n");
  const steps = [...checks, ...staticScripts];
  assert.equal(lines.length, steps.length);
  for (const [i, name] of steps.entries()) {
    assert.match(lines[i], new RegExp(`^${name} passed in [0-9.]+s$`, "u"));
    assert.equal(project.read(`node_modules/.cache/gate/${name}.log`), `running ${name}\n`);
  }
});

for (const [directory, state, scripts] of [
  ["scripts/ci", "committed", true],
  ["packages/core", "committed", false],
  ["tooling", "staged", true],
  ["infra", "unstaged", true],
  ["apps/docs", "untracked", true],
  [".github/workflows", "untracked", true],
]) {
  test(`${state} change in ${directory} ${scripts ? "runs" : "skips"} script tests after affected tests`, (t) => {
    const project = fixture(t);
    const { git } = project;
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("add", "scripts/ci");
    if (state !== "untracked") {
      project.write(directory, "base");
      git("add", directory);
    }
    git("commit", "-qm", "base", "--allow-empty");
    git("remote", "add", "origin", ".");
    git("switch", "-qc", "feature");
    project.write(directory, "changed");
    if (state === "committed" || state === "staged") git("add", directory);
    if (state === "committed") git("commit", "-qm", "change");

    const result = project.run();
    assert.equal(result.status, 0, result.stderr);
    const steps = result.stdout
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0]);
    assert.deepEqual(steps, [
      ...checks,
      "fetch",
      ...staticScripts,
      "affected",
      ...(scripts ? ["test:scripts"] : []),
    ]);
    assert.equal(project.read("node_modules/.cache/gate/fetch.log"), "");
    assert.equal(project.read("node_modules/.cache/gate/affected.log"), `running ${affected}\n`);
    const calls = [...checks, affected];
    if (scripts) calls.push("test:scripts");
    assert.deepEqual(project.read("calls").trim().split("\n"), calls);
  });
}

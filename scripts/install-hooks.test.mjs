import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("./install-hooks.mjs", import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "usine-hooks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, PATH: `${cwd}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1" };
  const options = { cwd, env, encoding: "utf8" };
  return {
    cwd,
    git: (...args) => execFileSync("git", args, options).trim(),
    install: () => execFileSync(process.execPath, [installer], options),
    options,
  };
}

test("prepare preserves the configured hooks in CI", (t) => {
  const { git, install, options } = fixture(t);
  git("init", "-q");
  git("config", "core.hooksPath", "existing");
  options.env.CI = "true";
  install();
  assert.equal(git("config", "core.hooksPath"), "existing");
});

test("prepare leaves Git configuration alone outside a work tree", (t) => {
  const { git, install } = fixture(t);
  git("config", "--global", "core.hooksPath", "existing");
  install();
  assert.equal(git("config", "--global", "core.hooksPath"), "existing");
  git("init", "--bare", "-q");
  install();
  assert.equal(git("config", "core.hooksPath"), "existing");
});

test("the installed pre-push hook refuses a push when a gate check fails", (t) => {
  const { cwd, git, install, options } = fixture(t);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "-qm", "base", "--allow-empty");
  git("init", "-q", "--bare", "remote.git");
  git("remote", "add", "origin", join(cwd, "remote.git"));
  mkdirSync(join(cwd, ".githooks"));
  copyFileSync(new URL("../.githooks/pre-push", import.meta.url), join(cwd, ".githooks/pre-push"));
  copyFileSync(new URL("./gate.mjs", import.meta.url), join(cwd, "gate.mjs"));
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$1" = gate ]; then exec node gate.mjs; fi
if [ "$1" = knip ]; then exit 17; fi
exit 0
`,
    { mode: 0o755 },
  );
  install();
  assert.equal(git("config", "--local", "core.hooksPath"), ".githooks");

  const push = spawnSync("git", ["push", "origin", "main"], options);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /knip failed \(exit 17\)/u);
  assert.equal(git("ls-remote", "--heads", "origin"), "");
});

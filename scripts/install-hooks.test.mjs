import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { staticChecks } from "./ci/static-checks.mjs";

const { prepare } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).scripts;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "usine-hooks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, PATH: `${cwd}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1" };
  const options = { cwd, env, encoding: "utf8" };
  writeFileSync(join(cwd, "effect-tsgo"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return {
    cwd,
    git: (...args) => execFileSync("git", args, options).trim(),
    install(directory = cwd) {
      mkdirSync(join(directory, "scripts"), { recursive: true });
      copyFileSync(
        new URL("./install-hooks.mjs", import.meta.url),
        join(directory, "scripts/install-hooks.mjs"),
      );
      execSync(prepare, { cwd: directory, env });
    },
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

test("prepare in an unpacked subdirectory preserves the enclosing repository's hooks", (t) => {
  const { cwd, git, install } = fixture(t);
  git("init", "-q");
  git("config", "core.hooksPath", "existing");
  install(join(cwd, "vendor/usine"));
  assert.equal(git("config", "core.hooksPath"), "existing");
});

function pushFixture(t, step) {
  const project = fixture(t);
  const { cwd, git } = project;
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  mkdirSync(join(cwd, ".githooks"));
  copyFileSync(new URL("../.githooks/pre-push", import.meta.url), join(cwd, ".githooks/pre-push"));
  mkdirSync(join(cwd, "scripts/ci"), { recursive: true });
  for (const file of ["gate.mjs", "ci/static-checks.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), join(cwd, "scripts", file));
  }
  for (const name of staticChecks) {
    writeFileSync(join(cwd, `scripts/ci/${name}.mjs`), "");
  }
  git("add", ".githooks", "scripts/gate.mjs", "scripts/ci");
  git("commit", "-qm", "base");
  git("init", "-q", "--bare", "remote.git");
  git("remote", "add", "origin", join(cwd, "remote.git"));
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
set -e
if [ "$1" = gate ]; then exec node scripts/gate.mjs; fi
${step}
`,
    { mode: 0o755 },
  );
  return project;
}

test("the installed pre-push hook refuses a push when a gate check fails", (t) => {
  const { git, install, options } = pushFixture(t, 'if [ "$1" = knip ]; then exit 17; fi');
  install();
  assert.equal(git("config", "--local", "core.hooksPath"), ".githooks");

  const push = spawnSync("git", ["push", "origin", "main"], options);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /knip failed \(exit 17\)/u);
  assert.equal(git("ls-remote", "--heads", "origin"), "");
});

test("a push from a linked worktree isolates Git operations in gate tests", (t) => {
  const { cwd, git, install, options } = pushFixture(
    t,
    `
if [ "$1" = test:scripts ]; then
  mkdir "$HOME/other"
  cd "$HOME/other"
  git init -q
  test "$(git config test.gateway)" = preserved
  echo change > sample
  git add .
fi`,
  );
  git("push", "-q", "origin", "main");
  const linked = join(cwd, "linked");
  git("worktree", "add", "-q", "-b", "feature", linked);
  install(linked);
  assert.equal(git("config", "--local", "core.hooksPath"), ".githooks");
  const index = git("-C", linked, "ls-files", "--stage");
  Object.assign(options.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "test.gateway",
    GIT_CONFIG_VALUE_0: "preserved",
  });
  git("-C", linked, "push", "-q", "origin", "feature");
  assert.equal(git("config", "--local", "core.bare"), "false");
  assert.equal(git("-C", linked, "ls-files", "--stage"), index);
  assert.equal(git("-C", "other", "ls-files"), "sample");
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../../.github/workflows/", import.meta.url);
const workflow = parse(readFileSync(new URL("ci.yml", root), "utf8"));
const macos = parse(readFileSync(new URL("macos.yml", root), "utf8"));

// Runs the `script` of a job that detects paths in a scratch repository.
const pathsFixture = (t, script) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-paths-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-qm", "common ancestor");
  const ancestor = git("rev-parse", "HEAD");
  /** Commits an empty `file` on `parent`, or on the current commit, and returns the commit. */
  const commitFile = (file, parent) => {
    if (parent) git("checkout", "--quiet", "--detach", parent);
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    writeFileSync(join(cwd, file), "");
    git("add", file);
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const output = join(cwd, "output");
  /** Returns the lines that the script writes to its output for an `event`. */
  const outputs = ({ event = "pull_request", base = "", head = "" }) => {
    writeFileSync(output, "");
    execFileSync("bash", ["-e", "-c", script], {
      cwd,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        BASE: base,
        HEAD: head,
        GITHUB_OUTPUT: output,
      },
    });
    return readFileSync(output, "utf8").split("\n").filter(Boolean);
  };
  return { ancestor, commitFile, outputs };
};

test("pull requests and main pushes run Git-tagged tests on Debian Bookworm", () => {
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.equal(workflow.on.pull_request, null);
  const job = workflow.jobs["git-oldest"];
  assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'push'");
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.equal(job.container, "node:22-bookworm");
  const commands = job.steps.map((step) => step.run).join("\n");
  for (const tool of ["gh", "jq", "zstd"])
    assert.match(
      commands,
      new RegExp(`apt-get install .*\\b${tool}\\b[\\s\\S]*git-tests\\.mjs`, "u"),
    );
  assert.match(commands, /git --version/u);
  assert.match(commands, /pnpm install --frozen-lockfile[\s\S]*node scripts\/ci\/git-tests\.mjs/u);
  const zstd = job.steps.findIndex(({ run }) => run?.includes("zstd"));
  const restore = job.steps.findIndex(({ uses }) => uses?.startsWith("actions/cache/restore@"));
  assert.ok(zstd < restore, "without zstd, the cache action doesn't find the cache of main");
});

test("the macOS path check ignores changes made only on the base branch", (t) => {
  const job = workflow.jobs["macos-changes"];
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job["runs-on"], "ubuntu-latest");
  const checkout = job.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0);
  const paths = job.steps.find(({ id }) => id === "paths");
  assert.equal(paths.env.BASE, "${{ github.event.pull_request.base.sha }}");
  assert.equal(paths.env.HEAD, "${{ github.event.pull_request.head.sha }}");
  assert.equal(job.outputs.changed, "${{ steps.paths.outputs.changed }}");
  assert.equal(job.outputs.rune, "${{ steps.paths.outputs.rune }}");

  const { ancestor, commitFile, outputs } = pathsFixture(t, paths.run);
  commitFile("packages/executor/base-only");
  // Not the first commit after the ancestor: the same commit in the loop would get the same SHA.
  const base = commitFile("apps/rune/Cargo.lock");
  for (const [file, expected] of [
    [".github/workflows/macos.yml", ["changed=true"]],
    [".github/workflows/ci.yml", []],
    ["packages/agents/pr-only", ["changed=true"]],
    ["packages/executor/pr-only", ["changed=true"]],
    ["apps/server/pr-only", ["changed=true"]],
    ["packages/core/pr-only", []],
    ["apps/rune/Cargo.lock", ["rune=true"]],
    ["apps/rune/Cargo.toml", ["rune=true"]],
    ["apps/rune/crates/core/src/updater/service.rs", ["rune=true"]],
    ["apps/rune/tests/macos_relaunch.rs", ["rune=true"]],
    ["apps/rune/crates/core/Cargo.toml", []],
    ["apps/rune/src/main.rs", []],
  ])
    assert.deepEqual(outputs({ base, head: commitFile(file, ancestor) }), expected, file);
});

const desktopPaths = workflow.jobs["desktop-changes"].steps.find(({ id }) => id === "paths");

test("a pull request runs only the desktop jobs that its changes need", (t) => {
  assert.equal(desktopPaths.env.BASE, "${{ github.event.pull_request.base.sha }}");
  assert.equal(desktopPaths.env.HEAD, "${{ github.event.pull_request.head.sha }}");
  const { ancestor, commitFile, outputs } = pathsFixture(t, desktopPaths.run);
  const base = commitFile("apps/rune/base-only");
  for (const [file, expected] of [
    ["apps/rune/src/main.rs", ["rune=true", "windows=true"]],
    ["apps/rune/crates/core/Cargo.toml", ["rune=true", "windows=true"]],
    [".github/workflows/ci.yml", ["rune=true", "windows=true"]],
    [".github/workflows/desktop-release.yml", ["windows=true"]],
    [".github/release/lib.sh", ["windows=true"]],
    ["apps/server/src/main.ts", []],
    ["packages/orchestrator/src/task.ts", []],
    ["packages/api/src/run.ts", []],
  ])
    assert.deepEqual(outputs({ base, head: commitFile(file, ancestor) }), expected, file);
});

test("a push to main and a manual run start every desktop job", (t) => {
  const { outputs } = pathsFixture(t, desktopPaths.run);
  for (const event of ["push", "workflow_dispatch"])
    assert.deepEqual(outputs({ event }), ["rune=true", "windows=true"], event);
});

test("a pull request that changes a file the rune job reads outside the app's folder runs the job", (t) => {
  const { ancestor, commitFile, outputs } = pathsFixture(t, desktopPaths.run);
  const files = new Set(
    workflow.jobs.rune.steps.flatMap(({ run }) => run?.match(/scripts\/ci\/[\w-]+\.mjs/gu) ?? []),
  );
  const repository = new URL("../../", import.meta.url);
  const sources = execFileSync("git", ["ls-files", "-z", "--", "apps/rune/*.rs"], {
    cwd: repository,
    encoding: "utf8",
  }).split("\0");
  // `include_str!` starts at the file's folder, and `CARGO_MANIFEST_DIR` at its crate's folder.
  const reads =
    /include_(?:str|bytes)!\(\s*"([^"]+)"|env!\("CARGO_MANIFEST_DIR"\),\s*"\/([^"]+)"/gu;
  for (const source of sources.filter(Boolean)) {
    const crate = source.match(/^apps\/rune\/(?:crates\/[^/]+\/)?/u)[0];
    for (const [, included, read] of readFileSync(new URL(source, repository), "utf8").matchAll(
      reads,
    )) {
      const file = included ? posix.join(posix.dirname(source), included) : posix.join(crate, read);
      if (!file.startsWith("apps/rune/")) files.add(file);
    }
  }
  assert.ok(files.has("packages/api/src/needs/needs.ts"), [...files].join("\n"));
  for (const file of files)
    assert.ok(
      outputs({ base: ancestor, head: commitFile(file, ancestor) }).includes("rune=true"),
      file,
    );
});

test("the desktop jobs start as soon as the paths are known", () => {
  for (const [name, output] of [
    ["rune", "rune"],
    ["rune-windows", "windows"],
    ["windows-server", "windows"],
  ]) {
    const job = workflow.jobs[name];
    assert.equal(job.needs, "desktop-changes", name);
    assert.equal(job.if, `needs.desktop-changes.outputs.${output} == 'true'`, name);
  }
  assert.deepEqual(workflow.jobs["desktop-changes"].outputs, {
    rune: "${{ steps.paths.outputs.rune }}",
    windows: "${{ steps.paths.outputs.windows }}",
  });
});

test("the Windows job waits for the staged server only at the step before the installer test", (t) => {
  const { steps, permissions } = workflow.jobs["rune-windows"];
  const index = steps.findIndex(({ run }) => run?.includes("gh run download"));
  const download = steps[index];
  assert.match(steps[index + 1].run, /server\/server\.tar\.gz/u);
  assert.equal(permissions.actions, "read");
  assert.ok(download["timeout-minutes"] <= 10);
  const upload = workflow.jobs["windows-server"].steps.find(({ uses }) =>
    uses?.startsWith("actions/upload-artifact@"),
  );

  // The stub finds the artifact on the third call, as when the staging ends after the build.
  const cwd = mkdtempSync(join(tmpdir(), "windows-server-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  writeFileSync(join(cwd, "gh"), '#!/bin/sh\necho "$*" >> calls\n[ "$(wc -l < calls)" -ge 3 ]\n', {
    mode: 0o755,
  });
  writeFileSync(join(cwd, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
  execFileSync("bash", ["-e", "-c", download.run], {
    cwd,
    env: {
      ...process.env,
      PATH: `${cwd}:${process.env.PATH}`,
      GITHUB_RUN_ID: "42",
      GITHUB_REPOSITORY: "org/repo",
    },
  });
  const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  assert.equal(calls[2], `run download 42 --repo org/repo --name ${upload.with.name} --dir server`);
});

test("a pull request that changes the desktop app's dependencies, updater, or script folders tests it on macOS", () => {
  const job = workflow.jobs["rune-macos"];
  assert.equal(job.needs, "macos-changes");
  assert.equal(job.if, "needs.macos-changes.outputs.rune == 'true'");
  assert.equal(job["runs-on"], "macos-15");
  const toolchain = ({ steps }) =>
    steps.find(({ uses }) => uses?.startsWith("dtolnay/rust-toolchain@")).with.toolchain;
  assert.equal(toolchain(job), toolchain(workflow.jobs.rune));
  const commands = job.steps.flatMap(({ run }) => run ?? []);
  assert.deepEqual(commands, [
    "cargo build --locked --manifest-path apps/rune/Cargo.toml -p usine-rune",
    "cargo test --profile dev --locked --manifest-path apps/rune/Cargo.toml -p usine-rune --test macos_relaunch -- --nocapture",
    "cargo test --profile dev --locked --manifest-path apps/rune/Cargo.toml -p usine-rune-core --lib plugins",
  ]);
});

test("macOS runs the shell-out suites on matching pull requests and nightly on main", () => {
  const nightly = parse(readFileSync(new URL("macos-nightly.yml", root), "utf8"));
  assert.deepEqual(nightly.on.schedule, [{ cron: "17 4 * * *" }]);
  assert.equal(nightly.jobs.macos.if, "github.ref == 'refs/heads/main'");
  assert.equal(nightly.jobs.macos.uses, "./.github/workflows/macos.yml");
  assert.equal(workflow.jobs.macos.needs, "macos-changes");
  assert.equal(workflow.jobs.macos.if, "needs.macos-changes.outputs.changed == 'true'");
  assert.equal(workflow.jobs.macos.uses, nightly.jobs.macos.uses);
  assert.equal(macos.on.workflow_call, null);
  const job = macos.jobs.macos;
  assert.equal(job["runs-on"], "macos-latest");
  const commands = job.steps.map((step) => step.run);
  const chromium = commands.indexOf("pnpm --filter @usine/server exec playwright install chromium");
  const tests = commands.indexOf("pnpm turbo run test --concurrency=1 ${{ matrix.filters }}");
  const install = commands.indexOf("pnpm install --frozen-lockfile");
  assert.ok(install >= 0 && install < chromium && chromium < tests);
  assert.doesNotMatch(JSON.stringify(macos), /USINE_SANDBOX_TEST_RUNTIME/u);
});

test("both macOS legs run their suites at the same time, and the failure of either fails CI", () => {
  const { name, steps, strategy, ...job } = macos.jobs.macos;
  assert.equal(name, "macos (${{ matrix.leg }})");
  const legs = strategy.matrix.include;
  const suites = Object.fromEntries(
    legs.map(({ leg, filters }) => [leg, filters.split(" ").sort()]),
  );
  assert.deepEqual(suites, {
    server: ["--filter=@usine/server"],
    "executor-agents": ["--filter=@usine/agents", "--filter=@usine/executor"],
  });
  assert.equal(strategy["fail-fast"], false);
  assert.ok((strategy["max-parallel"] ?? legs.length) >= legs.length);
  assert.equal(job.concurrency, undefined);
  for (const part of [job, ...steps]) assert.ok(!part["continue-on-error"]);
});

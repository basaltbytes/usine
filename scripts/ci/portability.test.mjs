import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../../.github/workflows/", import.meta.url);
const workflow = parse(readFileSync(new URL("ci.yml", root), "utf8"));
const macos = parse(readFileSync(new URL("macos.yml", root), "utf8"));
const nightly = parse(readFileSync(new URL("macos-nightly.yml", root), "utf8"));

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
  assert.equal(job.container.image, "node:22-bookworm");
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

test("git-oldest can use Git in the workspace, which another user owns in the container", (t) => {
  const step = workflow.jobs["git-oldest"].steps.find(({ run }) => run?.includes("git-tests.mjs"));
  // Git 2.39 compares the physical path of a repository with safe.directory as written.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "git-oldest-")));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  execFileSync("git", ["init", "--quiet"], { cwd });
  // In place of the script, list files as the script does first.
  writeFileSync(join(cwd, "node"), "#!/bin/sh\nexec git ls-files\n", { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${cwd}:${process.env.PATH}`,
    GITHUB_WORKSPACE: cwd,
    GIT_CONFIG_GLOBAL: join(cwd, "gitconfig"),
    // The system configuration of a machine can trust every folder. The container has none.
    GIT_CONFIG_NOSYSTEM: "1",
    // Git's own tests use this variable to simulate a repository of another user.
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
  };
  assert.throws(() => execFileSync("git", ["ls-files"], { cwd, env, stdio: "pipe" }), {
    status: 128,
  });
  execFileSync("sh", ["-e", "-c", step.run], { cwd, env, stdio: "pipe" });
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
    ...["manifest", "functions", "ui"].map((page) => [
      `apps/docs/src/content/docs/reference/desktop-plugins/${page}.md`,
      ["rune=true"],
    ]),
    ["examples/desktop-plugins/hello/AGENTS.md", ["rune=true"]],
    ["apps/server/src/main.ts", []],
    ["packages/orchestrator/src/task.ts", []],
    ["packages/api/src/run.ts", []],
  ])
    assert.deepEqual(outputs({ base, head: commitFile(file, ancestor) }), expected, file);
});

test("the path check fails when it can't compare the commits, so the gate doesn't pass", (t) => {
  const checkout = workflow.jobs["desktop-changes"].steps.find(({ uses }) =>
    uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkout.with["fetch-depth"], 0, "the merge base can be any number of commits back");
  const { ancestor, outputs } = pathsFixture(t, desktopPaths.run);
  assert.throws(() => outputs({ base: ancestor, head: "deadbeef" }), { status: 128 });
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
  const installer = steps[index + 1].run;
  assert.equal(permissions.actions, "read");
  assert.equal(download.shell, "bash", "the default shell of a Windows runner is PowerShell");
  assert.ok(download["timeout-minutes"] <= 10);
  const staging = workflow.jobs["windows-server"].steps;
  const upload = staging.find(({ uses }) => uses?.startsWith("actions/upload-artifact@"));

  const cwd = mkdtempSync(join(tmpdir(), "windows-server-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const stub = (name, script) =>
    writeFileSync(join(cwd, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const bash = (script, env) =>
    execFileSync("bash", ["-e", "-c", script], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, ...env },
    });

  const entry = "node_modules/@usine/server/dist/main.js";
  assert.ok(installer.includes(`server/${entry}`));
  stub("pnpm", '[ "$*" = "install --frozen-lockfile" ] && mkdir node_modules');
  stub(
    "node",
    `[ -d node_modules ] || exit 3 # The script needs the installed packages.
[ "$#" = 3 ] && [ "$1 $2" = "apps/rune/scripts/stage-server.mjs --out-dir" ] || exit 2
mkdir -p "$3/${dirname(entry)}" && echo staged > "$3/${entry}"`,
  );
  bash(staging.find(({ run }) => run?.includes("stage-server.mjs")).run, { RUNNER_TEMP: cwd });

  // The artifact exists 30 seconds after the first call, as when the staging ends after the build.
  writeFileSync(join(cwd, "clock"), "0\n");
  stub("sleep", 'echo "slept $1"\necho $(($(cat clock) + $1)) > clock');
  stub(
    "gh",
    `cat clock >> calls
[ "$(wc -l < calls)" -lt 9 ] || exit 0 # Ends the loop when no call can succeed.
[ "$GH_TOKEN" = token ] || exit 4
[ "$*" = "run download 42 --repo org/repo --name ${upload.with.name} --dir server" ] || exit 2
[ "$(cat clock)" -ge 30 ] || exit 1
mkdir -p server && cp "${upload.with.path.replace("${{ runner.temp }}", cwd)}" server/`,
  );
  const log = bash(download.run, {
    GH_TOKEN: download.env.GH_TOKEN.replace("${{ secrets.GITHUB_TOKEN }}", "token"),
    GITHUB_RUN_ID: "42",
    GITHUB_REPOSITORY: "org/repo",
  });
  const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").map(Number);
  assert.ok(calls.length > 1);
  for (const [i, time] of calls.entries())
    assert.ok(i === 0 || time > calls[i - 1], `no delay between calls: ${calls}`);
  const [, delay] = log.match(/slept (\d+)/u);
  assert.match(
    log,
    new RegExp(`^.*${upload.with.name}.*\\b42\\b.*\\b${delay} seconds.*\nslept`, "u"),
  );

  bash(installer.split("\n")[0]);
  assert.equal(readFileSync(join(cwd, "server", entry), "utf8"), "staged\n");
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
  assert.equal(nightly.jobs.macos.if, "github.event_name == 'schedule'");
  assert.equal(nightly.jobs.macos.needs, undefined, "a desktop failure doesn't skip the server");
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

test("the nightly run and a manual run on any branch run the whole desktop test suite on macOS", () => {
  assert.deepEqual(nightly.on, { schedule: [{ cron: "17 4 * * *" }], workflow_dispatch: null });
  const { steps, ...job } = nightly.jobs.rune;
  assert.equal(job["runs-on"], "macos-15");
  assert.equal(job.needs, undefined, "a server failure doesn't skip the desktop tests");
  const suite = ({ run }) => run?.startsWith("cargo nextest run ");
  assert.equal(steps.find(suite)?.run, workflow.jobs.rune.steps.find(suite).run);
  for (const part of [job, ...steps]) {
    assert.equal(part.if, undefined, "a manual run on a branch runs every step");
    assert.ok(!part["continue-on-error"]);
  }
});

test("the nightly desktop job has time for an uncached build and runs only pinned actions", () => {
  const { steps, "timeout-minutes": minutes } = nightly.jobs.rune;
  assert.ok(minutes >= 45 && minutes <= 60, "an uncached run takes about 29 minutes");
  const actions = steps.flatMap(({ uses }) => uses ?? []);
  for (const action of actions) assert.match(action, /^[^@]+@[0-9a-f]{40}$/u);
  const checkout = steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["persist-credentials"], false);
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

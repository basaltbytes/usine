import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../../.github/workflows/", import.meta.url);
const workflow = parse(readFileSync(new URL("ci.yml", root), "utf8"));
const macos = parse(readFileSync(new URL("macos.yml", root), "utf8"));

test("pull requests and main pushes run Git-tagged tests on Debian Bookworm", () => {
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.equal(workflow.on.pull_request, null);
  const job = workflow.jobs["git-oldest"];
  assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'push'");
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.equal(job.container, "node:22-bookworm");
  const commands = job.steps.map((step) => step.run).join("\n");
  assert.match(commands, /apt-get install .*\bgh\b[\s\S]*pnpm turbo run test/u);
  assert.match(commands, /apt-get install .*\bjq\b[\s\S]*pnpm turbo run test/u);
  assert.match(commands, /git --version/u);
  assert.match(commands, /pnpm install --frozen-lockfile[\s\S]*pnpm turbo run test/u);
  assert.match(commands, /-- --tags-filter=git --passWithNoTests/u);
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

  const cwd = mkdtempSync(join(tmpdir(), "macos-paths-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-qm", "common ancestor");
  const ancestor = git("rev-parse", "HEAD");
  const commitFile = (dir, filename) => {
    mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(join(cwd, dir, filename), "");
    git("add", dir);
    git("commit", "-qm", `${dir}/${filename}`);
    return git("rev-parse", "HEAD");
  };
  commitFile("packages/executor", "base-only");
  // Not the first commit after the ancestor: the same commit in the loop would get the same SHA.
  const base = commitFile("apps/rune", "Cargo.lock");
  const output = join(cwd, "output");
  for (const [dir, filename, expected] of [
    [".github/workflows", "macos.yml", "changed=true"],
    [".github/workflows", "ci.yml", ""],
    ["packages/agents", "pr-only", "changed=true"],
    ["packages/executor", "pr-only", "changed=true"],
    ["apps/server", "pr-only", "changed=true"],
    ["packages/core", "pr-only", ""],
    ["apps/rune", "Cargo.lock", "rune=true"],
    ["apps/rune", "Cargo.toml", "rune=true"],
    ["apps/rune/crates/core/src/updater", "service.rs", "rune=true"],
    ["apps/rune/tests", "macos_relaunch.rs", "rune=true"],
    ["apps/rune/crates/core", "Cargo.toml", ""],
    ["apps/rune/src", "main.rs", ""],
  ]) {
    git("checkout", "--quiet", "--detach", ancestor);
    const head = commitFile(dir, filename);
    writeFileSync(output, "");
    execFileSync("bash", ["-e", "-c", paths.run], {
      cwd,
      env: {
        ...process.env,
        BASE: base,
        HEAD: head,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(readFileSync(output, "utf8").trim(), expected, `${dir}/${filename}`);
  }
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
  assert.equal(job.name, "macos (${{ matrix.leg }})");
  assert.equal(job.strategy["fail-fast"], false);
  const legs = job.strategy.matrix.include;
  assert.deepEqual(
    legs.map(({ leg, filters }) => [leg, filters.match(/--filter=\S+/gu)]),
    [
      ["server", ["--filter=@usine/server"]],
      ["executor-agents", ["--filter=@usine/executor", "--filter=@usine/agents"]],
    ],
  );
  assert.doesNotMatch(JSON.stringify(job), /USINE_SANDBOX_TEST_RUNTIME/u);

  const install = "pnpm install --frozen-lockfile";
  const suites = "pnpm turbo run test --concurrency=1 ${{ matrix.filters }}";
  const verify = "node scripts/ci/turbo-cache.mjs verify";
  const commands = (leg) =>
    job.steps
      .filter(({ if: condition }) => !condition || condition === `matrix.leg == '${leg}'`)
      .flatMap(({ run }) => run ?? []);
  // Tests of the server suite start Chromium.
  assert.deepEqual(commands("server"), [
    install,
    "pnpm --filter @usine/server exec playwright install chromium",
    suites,
    verify,
  ]);
  const [first, second, clis, scripted, last, ...rest] = commands("executor-agents");
  assert.deepEqual([first, second, last, rest], [install, suites, verify, []]);
  assert.match(clis, /^npm install --prefix "\$RUNNER_TEMP\/clis" /u);
  // The scripted tests import the builds that the suites' run made.
  assert.match(scripted, /pnpm --filter @usine\/agents test:integration:scripted$/u);
});

test("a CI run starts at most 3 of the organization's 5 concurrent macOS jobs", () => {
  const count = (jobs) =>
    Object.values(jobs)
      .filter((job) => String(job["runs-on"]).startsWith("macos"))
      .reduce((sum, job) => sum + (job.strategy?.matrix.include.length ?? 1), 0);
  assert.equal(workflow.jobs.macos.uses, "./.github/workflows/macos.yml");
  assert.ok(count(workflow.jobs) + count(macos.jobs) <= 3);
});

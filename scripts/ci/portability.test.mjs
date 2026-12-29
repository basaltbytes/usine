import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "node:util";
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
  assert.equal(macos.jobs.macos["runs-on"], "macos-latest");
  assert.doesNotMatch(JSON.stringify(macos), /USINE_SANDBOX_TEST_RUNTIME/u);
});

test("both macOS legs run at the same time, and the failure of either fails CI", () => {
  const { name, steps, strategy, ...job } = macos.jobs.macos;
  assert.equal(name, "macos (${{ matrix.leg }})");
  const legs = strategy.matrix.include;
  assert.deepEqual(legs.map(({ leg }) => leg).sort(), ["executor-agents", "server"]);
  assert.equal(strategy["fail-fast"], false);
  assert.ok((strategy["max-parallel"] ?? legs.length) >= legs.length);
  assert.equal(job.concurrency, undefined);
  for (const part of [job, ...steps]) assert.ok(!part["continue-on-error"]);
});

test("each macOS leg runs its suites, and the scripted tests use the oldest supported CLIs", async (t) => {
  const { catalog } = await import("../../packages/agents/dist/harness/catalog.js");
  const temp = mkdtempSync(join(tmpdir(), "macos-legs-"));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const bin = join(temp, "bin");
  mkdirSync(bin);
  // Each stub prints its arguments, then fails, so a step that hides a failure shows up. The pnpm
  // stub also reports the CLIs that its command finds, and the npm stub installs them.
  const stub = (command, body) =>
    writeFileSync(
      join(bin, command),
      `#!/bin/bash\nprintf '%s\\n' ${command} "$@"\n${body}\nexit 7\n`,
      { mode: 0o755 },
    );
  stub("node", "");
  stub("pnpm", "command -v claude codex >&2");
  // Other versions that the runner has in its PATH. The scripted tests must not find these.
  stub("claude", "");
  stub("codex", "");
  stub(
    "npm",
    `while [ $# -gt 0 ] && [ "$1" != --prefix ]; do shift; done
mkdir -p "$2/node_modules/.bin"
for cli in claude codex; do
  printf '#!/bin/bash\\n' > "$2/node_modules/.bin/$cli"
  chmod +x "$2/node_modules/.bin/$cli"
done`,
  );

  const { steps, strategy } = macos.jobs.macos;
  const run = ({ leg, filters }) =>
    steps
      .filter(({ if: condition }) => !condition || condition === `matrix.leg == '${leg}'`)
      .filter((step) => step.run)
      .map((step) => {
        const script = step.run.replaceAll("${{ matrix.filters }}", filters);
        const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", script], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp },
          encoding: "utf8",
        });
        assert.equal(status, 7, `the step must fail when its command fails: ${step.run}`);
        return { args: stdout.trim().split("\n"), clis: stderr.trim().split("\n") };
      });
  const [server, executorAgents] = ["server", "executor-agents"].map((leg) =>
    run(strategy.matrix.include.find((entry) => entry.leg === leg)),
  );

  const install = ["pnpm", "install", "--frozen-lockfile"];
  const verify = ["node", "scripts/ci/turbo-cache.mjs", "verify"];
  const suites = (...packages) =>
    ["pnpm", "turbo", "run", "test", "--concurrency=1"]
      .concat(packages.map((name) => `--filter=${name}`))
      .sort();
  // The order of Turbo's options doesn't change what it runs. An added option, such as `--dry`, can.
  const commands = (calls) =>
    calls.map(({ args }) => (args[1] === "turbo" ? args.toSorted() : args));

  // Tests of the server suite start Chromium.
  assert.deepEqual(commands(server), [
    install,
    ["pnpm", "--filter", "@usine/server", "exec", "playwright", "install", "chromium"],
    suites("@usine/server"),
    verify,
  ]);

  // The scripted tests import the builds that the suites' run made.
  const [first, second, npm, scripted, ...rest] = commands(executorAgents);
  assert.deepEqual([first, second], [install, suites("@usine/executor", "@usine/agents")]);
  assert.deepEqual(scripted, ["pnpm", "--filter", "@usine/agents", "test:integration:scripted"]);
  assert.deepEqual(rest, [verify]);

  const oldest = ["claude", "codex"].map((id) => {
    const { worker } = catalog.descriptors.find((harness) => harness.id === id);
    return `${worker.install[0].name}@${worker.minimumVersion.value}`;
  });
  // The stub installs the CLIs whatever its options, but npm doesn't: `--dry-run`,
  // `--package-lock-only`, and `--no-bin-links` leave no executable. An option that isn't listed
  // here throws.
  const { positionals, values } = parseArgs({
    args: npm.slice(1),
    allowNegative: true,
    allowPositionals: true,
    options: {
      audit: { type: "boolean" },
      fund: { type: "boolean" },
      prefix: { type: "string" },
    },
  });
  assert.equal(npm[0], "npm");
  assert.deepEqual(positionals.toSorted(), ["install", ...oldest].sort());
  const installed = join(values.prefix, "node_modules/.bin");
  assert.deepEqual(executorAgents[3].clis, [join(installed, "claude"), join(installed, "codex")]);
});

test("a CI run starts at most 3 of the organization's 5 concurrent macOS jobs", () => {
  // The matrix values of each job that GitHub starts. An `include` entry extends the combinations
  // whose values it doesn't change. When there are none, it adds a combination.
  const combinations = ({ include = [], ...keys } = {}) => {
    const names = Object.keys(keys);
    const crossed = names.reduce(
      (all, name) =>
        all.flatMap((values) => keys[name].map((value) => ({ ...values, [name]: value }))),
      names.length > 0 || include.length === 0 ? [{}] : [],
    );
    const added = [];
    for (const entry of include) {
      const extended = crossed.filter((values) =>
        names.every((name) => !(name in entry) || entry[name] === values[name]),
      );
      for (const values of extended) Object.assign(values, entry);
      if (extended.length === 0) added.push(entry);
    }
    return [...crossed, ...added];
  };
  // Only `runs-on` selects the runner. A matrix value counts when `runs-on` refers to it.
  const runsOnMacos = (runner, values) =>
    /macos/u.test(
      JSON.stringify(runner).replace(/\bmatrix\.([\w-]+)/gu, (_, name) =>
        JSON.stringify(values[name]),
      ),
    );
  // A caller's matrix multiplies the jobs of the workflow that it calls.
  const macosJobs = ({ jobs }) =>
    Object.values(jobs).reduce((sum, { strategy, uses, "runs-on": runner }) => {
      const started = combinations(strategy?.matrix);
      return uses
        ? sum +
            started.length * macosJobs(parse(readFileSync(new URL(`../../${uses}`, root), "utf8")))
        : sum + started.filter((values) => runsOnMacos(runner, values)).length;
    }, 0);
  const started = macosJobs(workflow);
  assert.ok(started <= 3, `a CI run starts ${started} macOS jobs`);
});

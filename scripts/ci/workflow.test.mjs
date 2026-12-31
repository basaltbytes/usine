import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { workflowFiles, workflowSteps } from "./workflow-steps.mjs";

const workflowText = readFileSync(
  new URL("../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const workflow = parse(workflowText);
const root = new URL("../../", import.meta.url);
const macos = parse(readFileSync(new URL(".github/workflows/macos.yml", root), "utf8"));
const testTasks = (plan) =>
  plan.tasks.filter(({ task }) => task === "test").map(({ taskId }) => taskId);

// Evaluates a workflow value whose `${{ }}` expression uses only operators that JavaScript shares.
const evaluate = (value, { blacksmith, hosted, matrix }) => {
  const [, expression] = value.match(/^\$\{\{ (.+) \}\}$/u);
  return new Function("vars", "inputs", "matrix", `return ${expression};`)(
    { CI_BLACKSMITH: blacksmith },
    { hosted },
    matrix,
  );
};

// Runs the shell of the step "Run tests" with stubs for the commands it calls, and returns the
// Vitest worker limit and the arguments that pnpm gets.
const runTestsStep = (context) => {
  const step = workflow.jobs.test.steps.find(({ name }) => name === "Run tests");
  const script = step.run.replaceAll(
    /\$\{\{ matrix\.(\w+) \}\}/gu,
    (_, key) => context.matrix[key],
  );
  const env = Object.fromEntries(
    Object.entries(step.env).map(([name, value]) => [name, evaluate(value, context)]),
  );
  const bin = mkdtempSync(join(tmpdir(), "run-tests-"));
  try {
    const stub = (name, body) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub("pnpm", `printf '%s\\n' "$VITEST_MAX_WORKERS" "$@"`);
    stub("chown", "");
    stub("runuser", 'while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"');
    const output = execFileSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      env: { ...process.env, ...env, GITHUB_WORKSPACE: bin, PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    });
    const [workers, ...args] = output.trimEnd().split("\n");
    return { workers, args };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
};

test("browser test jobs use preinstalled matching Playwright browsers and bounded execution", () => {
  const job = workflow.jobs.test;
  assert.ok(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 30);
  assert.equal(job.container, "${{ matrix.container }}");
  for (const name of ["web", "server"]) {
    const leg = job.strategy.matrix.include.find(({ leg }) => leg === name);
    const pkg = JSON.parse(
      readFileSync(new URL(`../../apps/${name}/package.json`, import.meta.url)),
    );
    const version = pkg.devDependencies.playwright.replaceAll(".", "\\.");
    assert.match(
      leg.container.image,
      new RegExp(`^mcr\\.microsoft\\.com/playwright:v${version}-noble@sha256:[0-9a-f]{64}$`, "u"),
      `the ${name} container must pin the image matching its Playwright version by digest`,
    );
  }
  assert.equal(
    workflowText.match(/mcr\.microsoft\.com\/playwright:/gu).length,
    1,
    "the browser legs must share one container definition",
  );
  for (const step of job.steps) {
    assert.doesNotMatch(
      step.run ?? "",
      /\bplaywright\b[^\n]*\binstall/u,
      "browsers and their system dependencies come from the container image",
    );
    assert.doesNotMatch(
      step.uses ?? "",
      /playwright/iu,
      "browsers and their system dependencies come from the container image",
    );
    if (step.run?.includes("turbo run test")) {
      assert.ok(step["timeout-minutes"] > 0 && step["timeout-minutes"] <= 20);
    }
  }
});

test("the server test tools install from a per-image cache before any apt mirror", () => {
  const steps = workflow.jobs.test.steps;
  const setupIndex = steps.findIndex(({ name }) => name === "Install server test tools");
  const saveIndex = steps.findIndex(
    ({ uses, if: condition }) =>
      uses?.startsWith("actions/cache/save@") && condition?.includes("matrix.leg == 'server'"),
  );
  const restore = steps.find(({ id }) => id === "server-tools");
  const setup = steps[setupIndex];
  const save = steps[saveIndex];
  assert.ok(restore.uses.startsWith("actions/cache/restore@"));
  assert.ok(steps.indexOf(restore) < setupIndex && setupIndex < saveIndex);
  assert.equal(restore.if, "matrix.leg == 'server'");
  // The key names the image tag without its digest, so pinning or updating the
  // digest keeps the main cache that the tag already seeded.
  const keyStep = steps.find(({ id }) => id === "server-tools-key");
  assert.ok(steps.indexOf(keyStep) < steps.indexOf(restore));
  assert.equal(keyStep.if, "matrix.leg == 'server'");
  assert.equal(keyStep.env.IMAGE, "${{ matrix.container.image }}");
  assert.equal(restore.with.key, "${{ steps.server-tools-key.outputs.key }}");
  const server = workflow.jobs.test.strategy.matrix.include.find(({ leg }) => leg === "server");
  const keyScratch = mkdtempSync(join(tmpdir(), "server-tools-key-"));
  try {
    const output = join(keyScratch, "output");
    writeFileSync(output, "");
    execFileSync("sh", ["-c", keyStep.run], {
      env: { ...process.env, IMAGE: server.container.image, GITHUB_OUTPUT: output },
    });
    const tag = server.container.image.split("@")[0];
    assert.equal(readFileSync(output, "utf8"), `key=server-test-tools-${tag}-jq-lsof\n`);
  } finally {
    rmSync(keyScratch, { recursive: true, force: true });
  }
  assert.equal(setup.env.CACHE_HIT, "${{ steps.server-tools.outputs.cache-hit }}");
  assert.equal(setup.env.DEBS, restore.with.path);
  assert.equal(save.with.path, restore.with.path);
  assert.equal(save.with.key, "${{ steps.server-tools.outputs.cache-primary-key }}");
  assert.match(save.if, /steps\.server-tools\.outputs\.cache-hit != 'true'/u);
  assert.match(setup.env.APT_OPTIONS, /Acquire::Retries=\d+/u);
  assert.match(setup.env.APT_OPTIONS, /Acquire::http::Timeout=\d+/u);
  // Every apt-get call has its own time limit, and three attempts fit in the step timeout.
  const limits = [...setup.run.matchAll(/apt_get (\d+) /gu)].map(([, limit]) => Number(limit));
  const sleep = Number(setup.run.match(/sleep (\d+)/u)[1]);
  assert.match(setup.run, /timeout -k 5 "\$limit" apt-get /u);
  const calls = setup.run.split("\n").filter((line) => !/^\s*#/u.test(line));
  assert.ok(
    calls.filter((line) => /\bapt-get /u.test(line)).every((line) => /\btimeout /u.test(line)),
  );
  assert.equal(limits.length, 2);
  assert.ok(3 * limits.reduce((a, b) => a + b, 0) + 2 * sleep < setup["timeout-minutes"] * 60 - 30);

  // The apt-get stub mirrors real apt: a transient index fetch failure only warns
  // and exits 0 unless --error-on=any is set, a hard failure (such as a hash or size
  // mismatch during a mirror sync) exits 100 either way, and a missing package
  // index fails the download. Downloads land in Dir::Cache::archives (apt's default
  // archive directory when unset), which must already hold a partial/ directory, and
  // dpkg fails on an archive path that does not exist, such as an unexpanded glob.
  const install = ({ cacheHit, failedUpdates, packagesIndexed = false, hardFailure = false }) => {
    const scratch = mkdtempSync(join(tmpdir(), "server-tools-"));
    try {
      const bin = join(scratch, "bin");
      const debs = join(scratch, "debs");
      const calls = join(scratch, "calls");
      const state = join(scratch, "failed-updates");
      const lists = join(scratch, "lists");
      const seen = join(scratch, "sources");
      const imageSources = join(scratch, "ubuntu.sources");
      const defaultArchives = join(scratch, "apt-archives");
      mkdirSync(bin);
      mkdirSync(debs);
      mkdirSync(join(defaultArchives, "partial"), { recursive: true });
      writeFileSync(state, "0");
      writeFileSync(lists, "missing");
      writeFileSync(
        imageSources,
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble noble-updates",
          "",
          "## Security updates from security.ubuntu.com",
          "Types: deb",
          "URIs: http://security.ubuntu.com/ubuntu/",
          "Suites: noble-security",
          "",
        ].join("\n"),
      );
      if (cacheHit) writeFileSync(join(debs, "jq.deb"), "");
      const stub = (name, body) =>
        writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`, {
          mode: 0o755,
        });
      stub(
        "apt-get",
        `archives="${defaultArchives}"
for arg; do
  case "$arg" in
    Dir::Cache::archives=*) archives="\${arg#*=}" ;;
    Dir::Etc::SourceList=*) echo "list \${arg#*=}" >> "${seen}" ;;
    Dir::Etc::SourceParts=*) cat "\${arg#*=}"/*.sources >> "${seen}" ;;
  esac
done
case " $* " in
  *" update "*)
    failed=$(cat "${state}")
    if [ "$failed" -lt ${failedUpdates} ]; then
      echo $((failed + 1)) > "${state}"
      echo ${packagesIndexed ? "present" : "missing"} > "${lists}"
      ${
        hardFailure
          ? `echo "E: Failed to fetch noble-updates/main Packages  File has unexpected size. Mirror sync in progress?" >&2
      exit 100`
          : `echo "W: Some index files failed to download." >&2
      case " $* " in *" --error-on=any "*) exit 100 ;; esac`
      }
    else
      echo present > "${lists}"
    fi ;;
  *" --download-only "*)
    if [ "$(cat "${lists}")" != present ]; then echo "E: Unable to locate package jq" >&2; exit 100; fi
    if [ ! -d "$archives/partial" ]; then echo "E: Archives directory $archives/partial is missing." >&2; exit 100; fi
    touch "$archives/jq.deb" "$archives/lsof.deb" ;;
esac`,
      );
      stub(
        "dpkg",
        `[ "$1" = -i ] && shift
for deb; do
  [ -f "$deb" ] || { echo "dpkg: error: cannot access archive '$deb'" >&2; exit 2; }
done`,
      );
      stub("sleep", "");
      writeFileSync(
        join(bin, "timeout"),
        '#!/bin/sh\nwhile [ "$1" = -k ]; do shift 2; done\nshift\nexec "$@"\n',
        { mode: 0o755 },
      );
      const result = spawnSync("sh", ["-e", "-c", setup.run], {
        env: {
          ...process.env,
          ...setup.env,
          CACHE_HIT: cacheHit ? "true" : "",
          APT_SOURCES: imageSources,
          DEBS: debs,
          PATH: `${bin}:${process.env.PATH}`,
        },
        encoding: "utf8",
      });
      const log = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      const sources = existsSync(seen) ? readFileSync(seen, "utf8") : "";
      return { status: result.status, log, sources, debs };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  const hit = install({ cacheHit: true, failedUpdates: 0 });
  assert.equal(hit.status, 0);
  assert.ok(
    hit.log.every((call) => !call.startsWith("apt-get")),
    hit.log.join("\n"),
  );
  assert.equal(hit.log.at(-1), `dpkg -i ${join(hit.debs, "jq.deb")}`);

  const updates = (log) => log.filter((call) => call.endsWith(" update"));
  const downloads = (log) => log.filter((call) => call.includes(" --download-only "));

  const flakyMirror = install({ cacheHit: false, failedUpdates: 2 });
  assert.equal(flakyMirror.status, 0, flakyMirror.log.join("\n"));
  assert.equal(updates(flakyMirror.log).length, 3);
  assert.ok(
    updates(flakyMirror.log)
      .slice(0, 2)
      .every((call) => call.includes(" --error-on=any ")),
  );
  assert.ok(flakyMirror.log.some((call) => /--download-only.*\bjq lsof$/u.test(call)));
  // apt downloads into the cached directory, and dpkg installs what landed there.
  assert.equal(
    flakyMirror.log.at(-1),
    `dpkg -i ${join(flakyMirror.debs, "jq.deb")} ${join(flakyMirror.debs, "lsof.deb")}`,
  );
  // apt reads only the image's archive stanza, never security.ubuntu.com.
  assert.match(flakyMirror.sources, /^list \/dev\/null$/mu);
  assert.match(flakyMirror.sources, /URIs: http:\/\/archive\.ubuntu\.com\/ubuntu\//u);
  assert.doesNotMatch(flakyMirror.sources, /security\.ubuntu\.com/u);

  // A source that stays down (such as noble-updates mid-sync) while noble still serves jq and lsof.
  const partialMirror = install({ cacheHit: false, failedUpdates: 3, packagesIndexed: true });
  assert.equal(partialMirror.status, 0, partialMirror.log.join("\n"));
  assert.equal(updates(partialMirror.log).length, 3);
  assert.ok(!updates(partialMirror.log).at(-1).includes("--error-on=any"));
  assert.ok(partialMirror.log.at(-1).startsWith("dpkg -i"));

  // A pocket mid-sync makes apt-get update exit 100 even without --error-on=any, yet
  // the indexes it fetched still serve jq and lsof, so the last attempt downloads anyway.
  const syncingMirror = install({
    cacheHit: false,
    failedUpdates: 3,
    packagesIndexed: true,
    hardFailure: true,
  });
  assert.equal(syncingMirror.status, 0, syncingMirror.log.join("\n"));
  assert.equal(updates(syncingMirror.log).length, 3);
  assert.equal(downloads(syncingMirror.log).length, 1);
  assert.ok(syncingMirror.log.at(-1).startsWith("dpkg -i"));

  const downMirror = install({ cacheHit: false, failedUpdates: 3 });
  assert.notEqual(downMirror.status, 0);
  assert.equal(updates(downMirror.log).length, 3);
  assert.ok(downMirror.log.every((call) => !call.startsWith("dpkg")));

  const brokenMirror = install({ cacheHit: false, failedUpdates: 3, hardFailure: true });
  assert.notEqual(brokenMirror.status, 0);
  assert.equal(updates(brokenMirror.log).length, 3);
  assert.equal(downloads(brokenMirror.log).length, 1);
  assert.ok(brokenMirror.log.every((call) => !call.startsWith("dpkg")));
});

test("browser test tasks receive the container's Playwright browser registry", () => {
  const plan = JSON.parse(
    execFileSync(
      "corepack",
      [
        "pnpm",
        "turbo",
        "run",
        "test",
        "--dry=json",
        "--filter=@usine/web",
        "--filter=@usine/server",
      ],
      {
        cwd: root,
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright" },
        encoding: "utf8",
      },
    ),
  );
  for (const name of ["web", "server"]) {
    const task = plan.tasks.find(({ taskId }) => taskId === `@usine/${name}#test`);
    assert.ok(
      task.environmentVariables.configured.some((value) =>
        value.startsWith("PLAYWRIGHT_BROWSERS_PATH="),
      ),
      `${name} must receive the container browser registry in Turbo's strict environment`,
    );
  }
});

test("the CI matrix runs every package test task exactly once", () => {
  const expected = testTasks(
    JSON.parse(
      execFileSync("corepack", ["pnpm", "turbo", "run", "test", "--dry=json"], {
        cwd: root,
        encoding: "utf8",
      }),
    ),
  );
  const actual = workflow.jobs.test.strategy.matrix.include.flatMap((leg) =>
    testTasks(
      JSON.parse(
        execSync(`corepack pnpm turbo run test --dry=json --concurrency=1 ${leg.filters}`, {
          cwd: root,
          encoding: "utf8",
        }),
      ),
    ),
  );
  assert.deepEqual(actual.sort(), expected.sort());
});

test("every test leg hashes its builds as the static job does, so the build cache applies", () => {
  const plan = (...args) =>
    JSON.parse(
      execFileSync("corepack", ["pnpm", "turbo", "run", "--dry=json", ...args], {
        cwd: root,
        encoding: "utf8",
      }),
    );
  const builds = new Map(plan("build").tasks.map(({ taskId, hash }) => [taskId, hash]));
  for (const matrix of workflow.jobs.test.strategy.matrix.include) {
    // Arguments after `--` change the hash of every task in the run, builds included.
    const [turbo, run, ...args] = runTestsStep({ blacksmith: "true", matrix }).args;
    assert.deepEqual([turbo, run], ["turbo", "run"]);
    for (const { taskId, task, hash } of plan(...args).tasks) {
      if (task === "build") assert.equal(hash, builds.get(taskId), `${matrix.leg}: ${taskId}`);
    }
  }
});

test("the turbo cache carries builds only, and every job that runs checks or tests verifies it", () => {
  assert.equal(workflow.env.TURBO_RUN_SUMMARY, true);
  assert.equal(macos.env.TURBO_RUN_SUMMARY, true);
  const turboSteps = workflowSteps(workflowFiles()).filter(
    ({ step }) => step.with?.path === ".turbo",
  );
  const restores = turboSteps.filter(({ step }) => step.uses.startsWith("actions/cache/restore@"));
  assert.deepEqual(restores.map(({ file, job }) => `${file} ${job}`).sort(), [
    "ci.yml flake",
    "ci.yml git-oldest",
    "ci.yml latency",
    "ci.yml packed",
    "ci.yml static",
    "ci.yml test",
    "deploy-docs.yml deploy",
    "preview.yml publish",
    "release.yml next",
    "release.yml release",
  ]);
  for (const { step } of restores) {
    assert.equal(step.with.key, "turbo-builds-${{ runner.os }}-${{ github.sha }}");
    assert.equal(step.with["restore-keys"].trim(), "turbo-builds-${{ runner.os }}-");
  }
  const steps = workflow.jobs.static.steps;
  const save = steps.findIndex(({ uses }) => uses?.startsWith("actions/cache/save@"));
  const pruneStep = steps.findIndex(({ run }) => run === "node scripts/ci/turbo-cache.mjs prune");
  assert.ok(pruneStep >= 0 && pruneStep === save - 1);
  assert.equal(steps[pruneStep].if, steps[save].if);
  const jobs = { ...workflow.jobs, macos: macos.jobs.macos };
  for (const name of ["static", "test", "git-oldest", "macos"]) {
    const jobSteps = jobs[name].steps;
    const lastTurbo = jobSteps.findLastIndex(({ run }) =>
      /pnpm (build|check)$|turbo run (build|check|test)|git-tests\.mjs/u.test(run ?? ""),
    );
    const verify = jobSteps.findIndex(
      ({ run }) => run === "node scripts/ci/turbo-cache.mjs verify",
    );
    assert.ok(lastTurbo >= 0 && verify > lastTurbo, `${name} verifies after its last turbo run`);
  }
});

test("only the listed jobs save a cache, and the Turbo and Rust caches of CI only on main", () => {
  const saves = { main: [], anyRef: [] };
  for (const { file, job, step } of workflowSteps(workflowFiles())) {
    const rust = step.uses?.startsWith("Swatinem/rust-cache@");
    if (!rust && !/^actions\/cache(?:\/save)?@/u.test(step.uses ?? "")) continue;
    const onMain = rust
      ? step.with?.["save-if"] === "${{ github.ref == 'refs/heads/main' }}"
      : /^github\.ref == 'refs\/heads\/main'(?: && [^|]+)?$/u.test(step.if ?? "");
    saves[onMain ? "main" : "anyRef"].push(`${file} ${job}: ${rust ? "Rust" : step.with.path}`);
  }
  assert.deepEqual(saves.main.sort(), [
    "ci.yml rune-windows: Rust",
    "ci.yml rune: Rust",
    "ci.yml static: .turbo",
  ]);
  // The server test tools take under 1 MB, and rune-macos never runs on main. The pnpm store that
  // setup-node saves is outside this rule, so a new job that saves one passes.
  const nodeRuntime = "${{ runner.temp }}/node-cache";
  assert.deepEqual(saves.anyRef.sort(), [
    "ci.yml flake: /var/cache/server-test-tools",
    "ci.yml rune-macos: Rust",
    "ci.yml test: /var/cache/server-test-tools",
    `desktop-release.yml build-linux-arm64: ${nodeRuntime}`,
    "desktop-release.yml build-linux-arm64: Rust",
    `desktop-release.yml build-linux-x64: ${nodeRuntime}`,
    "desktop-release.yml build-linux-x64: Rust",
    `desktop-release.yml build-macos-arm64: ${nodeRuntime}`,
    "desktop-release.yml build-macos-arm64: Rust",
    `desktop-release.yml build-macos-x64: ${nodeRuntime}`,
    "desktop-release.yml build-macos-x64: Rust",
    "desktop-release.yml build-windows-arm64: Rust",
    "desktop-release.yml build-windows-x64: Rust",
  ]);
});

test("a change of the desktop app's script folders runs their tests on macOS", () => {
  const script = workflow.jobs["macos-changes"].steps.find(({ id }) => id === "paths").run;
  const [, paths] = script.match(/ -- ([^)]+)\)\nif [^\n]+\n\s+echo "rune=true"/u) ?? [];
  const folder = "apps/rune/crates/core/src/plugins";
  assert.ok(paths?.split(" ").includes(folder), `${folder} starts the job rune-macos`);

  const runs = workflow.jobs["rune-macos"].steps.map(({ run }) => run ?? "");
  const build = runs.findIndex((run) => run.startsWith("cargo build "));
  const tests = runs.findIndex((run) => run.endsWith(" -p usine-rune-core --lib plugins"));
  assert.ok(build >= 0 && tests > build, "the tests reuse what the build compiled");
  assert.match(runs[tests], /^cargo test --profile dev --locked /u);
});

test("static and test run on ubuntu-latest unless CI_BLACKSMITH is true and hosted isn't set", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.hosted.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.hosted.default, false);
  const { static: staticJob, test: testJob } = workflow.jobs;
  const staticConcurrency = ["pnpm build", "pnpm check"].map((command) => {
    const step = staticJob.steps.find(({ run }) => run === command);
    assert.ok(step?.env?.TURBO_CONCURRENCY, `${command} sets its concurrency`);
    return step.env.TURBO_CONCURRENCY;
  });
  // Turbo concurrency and Vitest workers of each leg on Blacksmith's 8 vCPUs.
  const onBlacksmith = {
    web: ["1", "4"],
    server: ["1", ""],
    engine: ["2", "4"],
    executor: ["1", "8"],
    rest: ["2", "6"],
  };
  const legs = testJob.strategy.matrix.include;
  assert.deepEqual(legs.map(({ leg }) => leg).sort(), Object.keys(onBlacksmith).sort());

  // Only a manual dispatch has the input, and a variable that isn't set is empty.
  for (const blacksmith of ["true", "false", ""]) {
    for (const hosted of [undefined, false, true]) {
      const context = { blacksmith, hosted };
      const moved = blacksmith === "true" && hosted !== true;
      const label = JSON.stringify(context);
      const runner = moved ? "blacksmith-8vcpu-ubuntu-2404" : "ubuntu-latest";
      assert.equal(evaluate(staticJob["runs-on"], context), runner, `static ${label}`);
      assert.equal(evaluate(testJob["runs-on"], context), runner, `test ${label}`);
      for (const value of staticConcurrency)
        assert.equal(evaluate(value, context), moved ? "8" : "1", `static ${label}`);
      for (const matrix of legs) {
        const [concurrency, workers] = moved ? onBlacksmith[matrix.leg] : ["1", ""];
        const filters = matrix.filters.replaceAll("'", "").split(" ");
        assert.deepEqual(
          runTestsStep({ ...context, matrix }),
          { workers, args: ["turbo", "run", "test", `--concurrency=${concurrency}`, ...filters] },
          `test (${matrix.leg}) ${label}`,
        );
      }
    }
  }
});

test("setup-node caches the pnpm store in static and in the jobs that share the test job's step", () => {
  for (const name of ["static", "test", "podman", "flake"]) {
    const setups = workflow.jobs[name].steps.filter(({ uses }) =>
      uses?.startsWith("actions/setup-node@"),
    );
    assert.deepEqual(
      setups.map((step) => step.with.cache),
      ["pnpm"],
      name,
    );
  }
});

test("CI_BLACKSMITH_DESKTOP selects the runners of the desktop jobs", () => {
  assert.equal(
    workflow.jobs["rune-windows"]["runs-on"],
    "${{ vars.CI_BLACKSMITH_DESKTOP == 'true' && 'blacksmith-16vcpu-windows-2025' || 'windows-2025' }}",
  );
  assert.equal(
    workflow.jobs.rune["runs-on"],
    "${{ vars.CI_BLACKSMITH_DESKTOP == 'true' && 'blacksmith-8vcpu-ubuntu-2404' || 'ubuntu-latest' }}",
  );
});

test("CI has a read-only token by default and uses no custom secret", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(workflowText, /id-token:\s*write/u);
  const secrets = [...workflowText.matchAll(/\bsecrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
  assert.deepEqual(
    secrets.filter((name) => name !== "GITHUB_TOKEN"),
    [],
  );
});

test("the sandbox's container tests run on Docker and on Podman", () => {
  const testStep = workflow.jobs.test.steps.find(({ name }) => name === "Run tests");
  assert.match(
    testStep.env.USINE_SANDBOX_TEST_RUNTIME,
    /matrix\.leg == 'executor' && 'docker'/u,
    "the executor leg runs sandbox container tests on Docker",
  );
  const podmanTest = workflow.jobs.podman.steps.find(({ env }) => env?.USINE_SANDBOX_TEST_RUNTIME);
  assert.equal(podmanTest.env.USINE_SANDBOX_TEST_RUNTIME, "podman");
  const [, podmanFile] = podmanTest.run.match(/vitest run (\S+)$/u);
  // The test skips without a runtime, and a file that doesn't exist would leave Podman untested.
  assert.ok(existsSync(new URL(`packages/executor/${podmanFile}`, root)), podmanFile);
});

test("only main updates the worker image's build cache", () => {
  const workerImage = parse(
    readFileSync(new URL("../../.github/workflows/worker-image.yml", import.meta.url), "utf8"),
  );
  const pushStep = workerImage.jobs.build.steps.find(({ id }) => id === "push");
  assert.equal(pushStep.env.UPDATE_CACHE, "${{ github.ref == 'refs/heads/main' }}");
});

test("mutation testing checks the pull request diff before installing or building", () => {
  const job = workflow.jobs.mutation;
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job["timeout-minutes"], 30);
  const [checkout, changes, ...steps] = job.steps;
  assert.ok(checkout.uses.startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(changes.run, "node scripts/ci/mutation.mjs --check");
  for (const step of steps) assert.equal(step.if, `steps.${changes.id}.outputs.changed == 'true'`);
  assert.deepEqual(steps.at(-1).run.trim().split("\n"), [
    "pnpm install --frozen-lockfile",
    "pnpm turbo run build --filter='@usine/config^...' --filter='@usine/core^...'",
    "node scripts/ci/mutation.mjs",
  ]);
});

test("CI has the listed jobs, and its gate job needs every other one", () => {
  const jobs = [
    "static",
    "test",
    "git-oldest",
    "podman",
    "macos-changes",
    "macos",
    "rune-macos",
    "flake",
    "packed",
    "mutation",
    "latency",
    "desktop-changes",
    "rune",
    "windows-server",
    "rune-windows",
  ];
  assert.deepEqual(Object.keys(workflow.jobs).sort(), [...jobs, "ci"].sort());
  assert.deepEqual([...workflow.jobs.ci.needs].sort(), jobs.sort());
  // A job skips when a job it needs skips, and the gate accepts a skipped job.
  for (const name of ["static", "test"])
    assert.equal(workflow.jobs[name].needs, undefined, `${name} runs on every event`);
});

test("the CI aggregate fails for failed or cancelled dependencies, including matrix failures", () => {
  const gate = workflow.jobs.ci;
  for (const dependency of gate.needs) {
    for (const result of ["success", "skipped", "failure", "cancelled"]) {
      const needs = Object.fromEntries(
        gate.needs.map((name) => [
          name,
          {
            result: name === dependency ? result : "success",
          },
        ]),
      );
      const check = spawnSync("bash", ["-e", "-o", "pipefail", "-c", gate.steps[0].run], {
        env: { ...process.env, RESULTS: JSON.stringify(needs) },
        encoding: "utf8",
      });
      assert.equal(
        check.status === 0,
        result === "success" || result === "skipped",
        `${dependency}: ${result}\n${check.stderr}`,
      );
    }
  }
});

const assertTimingLegs = (job, names) => {
  const legs = job.strategy.matrix.include;
  assert.equal(job.container, "${{ matrix.container }}");
  assert.deepEqual(
    legs.map(({ leg, share }) => (share ? `${leg} ${share}` : leg)),
    names,
  );
  const browser = workflow.jobs.test.strategy.matrix.include[0].container;
  for (const { leg, container } of legs)
    assert.deepEqual(container, leg === "node" ? undefined : browser);
  const commands = job.steps.map((step) => step.run).join("\n");
  assert.match(commands, /chown -R pwuser:pwuser/u);
  assert.match(commands, /runuser -u pwuser/u);
};

test("the static job runs no check that pnpm gate leaves out", () => {
  // These two need a build or the network, so the gate doesn't run them.
  const ciOnly = ["turbo-cache", "api-compatibility"];
  const scripts = workflow.jobs.static.steps.flatMap(({ run }) =>
    Array.from((run ?? "").matchAll(/scripts\/ci\/([\w-]+)\.mjs/gu), ([, name]) => name),
  );
  const unlisted = scripts.filter((name) => name !== "static-checks" && !ciOnly.includes(name));
  assert.deepEqual(unlisted, [], "add the check to staticChecks in scripts/ci/static-checks.mjs");
});

test("CI requires the repeat gate on pull requests", () => {
  const job = workflow.jobs.flake;
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job["timeout-minutes"], 25);
  assertTimingLegs(job, ["web 1/3", "web 2/3", "web 3/3", "server", "node"]);
  assert.equal(job.steps[0].with["fetch-depth"], 0);
  const gate = 'node scripts/ci/flake-gate.mjs "${{ matrix.leg }}" "${{ matrix.share }}"';
  assert.ok(job.steps.some(({ run }) => run?.includes(gate)));
  assert.ok(workflow.jobs.ci.needs.includes("flake"));
});

test("nightly timing tests run at 03:00 UTC on main and allow manual dispatch", () => {
  const nightly = parse(readFileSync(new URL(".github/workflows/flaky.yml", root), "utf8"));
  assert.deepEqual(nightly.on, { schedule: [{ cron: "0 3 * * *" }], workflow_dispatch: null });
  assert.deepEqual(nightly.permissions, { contents: "read", issues: "write" });
  const job = nightly.jobs.flaky;
  assertTimingLegs(job, ["web", "server", "node"]);
  assert.equal(
    job.if,
    "github.ref == 'refs/heads/main' || github.event_name == 'workflow_dispatch'",
  );
  const timing = job.steps.find(({ id }) => id === "timing");
  assert.match(timing.run, /node scripts\/ci\/flaky\.mjs/u);
  const report = job.steps.at(-1);
  assert.match(report.run, /node scripts\/ci\/flaky-issues\.mjs/u);
  assert.match(report.if, /failure\(\)/u);
  assert.equal(report.env.GITHUB_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
});

test("the rune job checks formatting, Clippy, dependencies, tests, pins and app-audit with SHA-pinned actions", () => {
  const job = workflow.jobs.rune;
  assert.ok(job, "rune job exists");
  assert.ok(
    job["timeout-minutes"] >= 40 && job["timeout-minutes"] <= 45,
    "a build without a cache takes about 25 minutes before the tests start",
  );
  assert.equal(job.permissions, undefined, "rune inherits read-only workflow permissions");

  const actions = job.steps.filter(({ uses }) => uses).map(({ uses }) => uses);
  assert.ok(actions.length >= 3, "rune uses checkout, toolchain, and rust-cache actions");
  for (const action of actions) {
    assert.match(action, /^[^@]+@[0-9a-f]{40}$/u, `action must be pinned by commit SHA: ${action}`);
  }
  const cacheStep = job.steps.find(({ uses }) => uses?.startsWith("Swatinem/rust-cache@"));
  assert.equal(cacheStep.with.workspaces, "apps/rune -> target");

  const runs = job.steps.map(({ run }) => run ?? "").join("\n");
  assert.match(
    runs,
    /cargo clippy --locked --manifest-path apps\/rune\/Cargo\.toml --workspace --all-targets -- -D warnings/u,
  );
  assert.match(runs, /cargo fmt --manifest-path apps\/rune\/Cargo\.toml --all --check/u);
  assert.match(runs, /node scripts\/ci\/rune-core-dependencies\.mjs/u);
  assert.match(
    runs,
    /cargo deny --manifest-path apps\/rune\/Cargo\.toml --locked check licenses bans sources/u,
  );
  assert.match(
    runs,
    /cargo nextest run --locked --manifest-path apps\/rune\/Cargo\.toml --workspace/u,
  );
  assert.match(runs, /scripts\/check_rune_pins\.py/u);
  assert.match(runs, /scripts\/app-audit.*--strict apps\/rune/u);
});

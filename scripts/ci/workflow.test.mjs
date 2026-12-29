import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { ALLOWED_JOBS, parseRunnerLabel } from "../../infra/ci-runner/webhook/config.mjs";
import {
  buildInstanceBody,
  renderExpectedEnv,
  renderStartupScript,
} from "../../infra/ci-runner/webhook/gce.mjs";

const workflowText = readFileSync(
  new URL("../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const workflow = parse(workflowText);
const root = new URL("../../", import.meta.url);
const macos = parse(readFileSync(new URL(".github/workflows/macos.yml", root), "utf8"));
const workflowsDir = new URL(".github/workflows/", root);
/** The steps of every workflow, each with its job as `<workflow file> <job>`. */
const allSteps = readdirSync(workflowsDir)
  .filter((file) => file.endsWith(".yml"))
  .flatMap((file) =>
    Object.entries(parse(readFileSync(new URL(file, workflowsDir), "utf8")).jobs).flatMap(
      ([name, job]) => (job.steps ?? []).map((step) => ({ job: `${file} ${name}`, step })),
    ),
  );
const testTasks = (plan) =>
  plan.tasks.filter(({ task }) => task === "test").map(({ taskId }) => taskId);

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

test("the server container reaps detached processes and installs its required CLI tools", () => {
  const job = workflow.jobs.test;
  const server = job.strategy.matrix.include.find(({ leg }) => leg === "server");
  assert.ok(server.container.options.split(/\s+/u).includes("--init"));
  const testIndex = job.steps.findIndex(({ run }) => run?.includes("turbo run test"));
  const setupIndex = job.steps.findIndex(
    ({ run, if: condition }) => condition === "matrix.leg == 'server'" && run?.includes("apt-get"),
  );
  assert.ok(setupIndex >= 0 && setupIndex < testIndex);
  const tests = job.steps[testIndex];
  assert.match(tests.run, /if \[ "\$\{\{ matrix.leg \}\}" = server \]; then/u);
  assert.match(tests.run, /chown -R pwuser:pwuser "\$GITHUB_WORKSPACE"/u);
  assert.match(tests.run, /runuser -u pwuser -- env "PATH=\$PATH" pnpm turbo run test/u);
  const setup = job.steps[setupIndex];
  assert.ok(setup["timeout-minutes"] > 0 && setup["timeout-minutes"] <= 6);
  for (const tool of ["jq", "lsof"]) {
    assert.match(
      setup.run,
      new RegExp(`apt(-get|_get \\d+) [^\\n]*install[^\\n]*\\b${tool}\\b`, "u"),
    );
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
  const run = workflow.jobs.test.steps.find(({ name }) => name === "Run tests").run;
  // Arguments after `--` change the hash of every task in the run, builds included.
  for (const command of run.match(/pnpm turbo run test[^\n]*/gu)) {
    assert.match(
      command,
      /^pnpm turbo run test --concurrency=(?:1|"\$TURBO_CONCURRENCY") \$\{\{ matrix\.filters \}\}$/u,
    );
  }
  const plan = (args) =>
    JSON.parse(
      execSync(`corepack pnpm turbo run ${args} --dry=json`, { cwd: root, encoding: "utf8" }),
    );
  const builds = new Map(plan("build").tasks.map(({ taskId, hash }) => [taskId, hash]));
  for (const leg of workflow.jobs.test.strategy.matrix.include) {
    const concurrency = leg.gcp_concurrency ?? "1";
    for (const { taskId, task, hash } of plan(`test --concurrency=${concurrency} ${leg.filters}`)
      .tasks) {
      if (task === "build") assert.equal(hash, builds.get(taskId), `${leg.leg}: ${taskId}`);
    }
  }
});

test("the turbo cache carries builds only, and every job that runs checks or tests verifies it", () => {
  assert.equal(workflow.env.TURBO_RUN_SUMMARY, true);
  assert.equal(macos.env.TURBO_RUN_SUMMARY, true);
  const turboSteps = allSteps.filter(({ step }) => step.with?.path === ".turbo");
  const restores = turboSteps.filter(({ step }) => step.uses.startsWith("actions/cache/restore@"));
  assert.deepEqual(restores.map(({ job }) => job).sort(), [
    "ci.yml flake",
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
      /pnpm (build|check)$|turbo run (build|check|test)/u.test(run ?? ""),
    );
    const verify = jobSteps.findIndex(
      ({ run }) => run === "node scripts/ci/turbo-cache.mjs verify",
    );
    assert.ok(lastTurbo >= 0 && verify > lastTurbo, `${name} verifies after its last turbo run`);
  }
});

test("only the listed jobs save a cache, and the Turbo and Rust caches of CI only on main", () => {
  const onMain = /^(?:\$\{\{ )?github\.ref == 'refs\/heads\/main'(?: && [^|]+)?(?: \}\})?$/u;
  const saves = { main: [], anyRef: [] };
  for (const { job, step } of allSteps) {
    const rust = step.uses?.startsWith("Swatinem/rust-cache@");
    if (!rust && !/^actions\/cache(?:\/save)?@/u.test(step.uses ?? "")) continue;
    const condition = String((rust ? step.with["save-if"] : step.if) ?? "");
    const ref = onMain.test(condition) ? "main" : "anyRef";
    saves[ref].push(`${job}: ${rust ? "Rust" : step.with.path}`);
  }
  assert.deepEqual(saves.main.sort(), [
    "ci.yml rune-windows: Rust",
    "ci.yml rune: Rust",
    "ci.yml static: .turbo",
  ]);
  // The server test tools take under 1 MB, and rune-macos never runs on main. This list leaves out
  // setup-node, which saves one pnpm store per system and lockfile.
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

test("ephemeral GCP runners are scoped to same-repo runs, isolated, bounded, and decoupled from workflow secrets", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.on.workflow_dispatch.inputs.hosted.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.hosted.default, false);
  assert.equal(workflow.jobs.prepare, undefined, "prepare job is replaced by webhook provisioning");
  assert.equal(
    workflow.jobs.cleanup,
    undefined,
    "cleanup job is replaced by webhook/reaper deletion",
  );
  assert.doesNotMatch(workflowText, /id-token:\s*write/u);

  // CI references no secrets other than GITHUB_TOKEN, and no workflow references runner/WIF credentials.
  const ciSecrets = [...workflowText.matchAll(/\bsecrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
  assert.ok(
    ciSecrets.every((name) => name === "GITHUB_TOKEN"),
    `ci.yml must not reference custom secrets: ${ciSecrets.join(", ")}`,
  );
  for (const filename of readdirSync(workflowsDir).filter((file) => file.endsWith(".yml"))) {
    const content = readFileSync(new URL(filename, workflowsDir), "utf8");
    assert.doesNotMatch(
      content,
      /RUNNER_JIT_TOKEN/u,
      `${filename} must not reference RUNNER_JIT_TOKEN`,
    );
    assert.doesNotMatch(
      content,
      /GCP_WIF_PROVIDER/u,
      `${filename} must not reference GCP_WIF_PROVIDER`,
    );
    assert.doesNotMatch(
      content,
      /GCP_LAUNCHER_SA/u,
      `${filename} must not reference GCP_LAUNCHER_SA`,
    );
    assert.doesNotMatch(
      content,
      /google-github-actions\/auth/u,
      `${filename} must not authenticate via GCP WIF`,
    );
  }

  for (const [name, expression] of [
    ["watchdog.if", workflow.jobs.watchdog.if],
    ["static.runs-on", workflow.jobs.static["runs-on"]],
    ["test.runs-on", workflow.jobs.test["runs-on"]],
  ]) {
    assert.ok(
      expression.includes("vars.CI_EPHEMERAL_RUNNERS == 'true'"),
      `${name} gates on CI_EPHEMERAL_RUNNERS`,
    );
    assert.ok(
      expression.includes("github.run_attempt == '1'"),
      `${name} falls back to ubuntu-latest on re-runs`,
    );
    assert.ok(
      expression.includes("inputs.hosted != true"),
      `${name} honors manual hosted dispatch fallback`,
    );
    assert.ok(
      expression.includes("github.actor != 'dependabot[bot]'"),
      `${name} excludes Dependabot actor`,
    );
    assert.ok(
      expression.includes("github.triggering_actor != 'dependabot[bot]'"),
      `${name} excludes Dependabot triggering_actor`,
    );
    assert.ok(
      expression.includes("github.event_name == 'push' && github.ref == 'refs/heads/main'"),
      `${name} restricts push runs to main`,
    );
    assert.ok(
      expression.includes("github.event_name == 'workflow_dispatch'"),
      `${name} allows workflow_dispatch`,
    );
    assert.ok(
      expression.includes(
        "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository",
      ),
      `${name} restricts pull_request runs to the same repository`,
    );
  }

  assert.match(
    workflow.jobs.static["runs-on"],
    /format\('ci-\{0\}-\{1\}-static', github\.run_id, github\.run_attempt\) \|\| 'ubuntu-latest'/u,
  );
  assert.match(
    workflow.jobs.test["runs-on"],
    /format\('ci-\{0\}-\{1\}-\{2\}', github\.run_id, github\.run_attempt, matrix\.leg\) \|\| 'ubuntu-latest'/u,
  );
  const onBlacksmith = "(vars.CI_BLACKSMITH == 'true' && inputs.hosted != true)";
  for (const name of ["static", "test"]) {
    assert.ok(
      workflow.jobs[name]["runs-on"].startsWith(
        `\${{ ${onBlacksmith} && 'blacksmith-8vcpu-ubuntu-2404' || `,
      ),
      `${name} runs on Blacksmith when CI_BLACKSMITH is set, except in a hosted dispatch`,
    );
  }
  assert.ok(
    workflow.jobs.watchdog.if.startsWith("vars.CI_BLACKSMITH != 'true' && "),
    "the watchdog waits for ephemeral runners only",
  );
  assert.equal(
    workflow.jobs["rune-windows"]["runs-on"],
    "${{ vars.CI_BLACKSMITH_DESKTOP == 'true' && 'blacksmith-16vcpu-windows-2025' || 'windows-2025' }}",
  );
  assert.equal(
    workflow.jobs.rune["runs-on"],
    "${{ vars.CI_BLACKSMITH_DESKTOP == 'true' && 'blacksmith-8vcpu-ubuntu-2404' || 'ubuntu-latest' }}",
  );
  assert.equal(workflow.jobs.static.needs, undefined, "static queues immediately without prepare");
  assert.equal(
    workflow.jobs.test.needs,
    undefined,
    "test matrix queues immediately without prepare",
  );

  // Every CI leg matches the webhook service's job allowlist and label parser.
  const ciLegs = ["static", ...workflow.jobs.test.strategy.matrix.include.map(({ leg }) => leg)];
  assert.deepEqual([...ALLOWED_JOBS].sort(), [...ciLegs].sort());
  for (const leg of ciLegs) {
    assert.deepEqual(parseRunnerLabel([`ci-98765-2-${leg}`]), {
      label: `ci-98765-2-${leg}`,
      runId: "98765",
      runAttempt: "2",
      job: leg,
    });
  }

  const runTestsStep = workflow.jobs.test.steps.find(({ name }) => name === "Run tests");
  assert.match(
    runTestsStep.env.USINE_SANDBOX_TEST_RUNTIME,
    /matrix\.leg == 'executor' && 'docker'/u,
    "the executor leg runs sandbox container tests on Docker",
  );
  const podmanTest = workflow.jobs.podman.steps.find(({ env }) => env?.USINE_SANDBOX_TEST_RUNTIME);
  assert.equal(podmanTest.env.USINE_SANDBOX_TEST_RUNTIME, "podman");
  const [, podmanFile] = podmanTest.run.match(/vitest run (\S+)$/u);
  // The test skips without a runtime, and a file that doesn't exist would leave Podman untested.
  assert.ok(existsSync(new URL(`packages/executor/${podmanFile}`, root)), podmanFile);

  // Verify GCE instance template produced by the webhook service keeps all Spot isolation guarantees.
  const instance = buildInstanceBody({
    project: "example-project",
    region: "europe-west1",
    zone: "europe-west1-b",
    machineType: "c3-standard-8",
    runnerImage: "example-image",
    network: "ci-runners",
    subnet: "ci-runners-eu-west1",
    vmName: "ci-98765-2-web",
    labels: { "ci-runner": "true" },
    jitConfig: "jit",
    expectedEnv: renderExpectedEnv({ repository: "org/repo", runId: "98765", runAttempt: "2" }),
    startupScript: renderStartupScript(),
  });
  assert.deepEqual(instance.serviceAccounts, []);
  assert.equal(instance.scheduling.provisioningModel, "SPOT");
  assert.equal(instance.scheduling.maxRunDuration.seconds, "1200");
  assert.equal(instance.scheduling.instanceTerminationAction, "DELETE");
  assert.match(instance.networkInterfaces[0].network, /\/networks\/ci-runners$/u);
  assert.match(instance.networkInterfaces[0].subnetwork, /\/subnetworks\/ci-runners-eu-west1$/u);
  const meta = new Map(instance.metadata.items.map(({ key, value }) => [key, value]));
  assert.equal(meta.get("block-project-ssh-keys"), "true");
  assert.equal(meta.get("enable-oslogin"), "false");
  assert.ok(
    meta
      .get("startup-script")
      .includes("ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/actions-runner/hooks/job-started.sh"),
  );

  const watchdog = workflow.jobs.watchdog;
  assert.ok(watchdog, "watchdog job exists to bound queued runs");
  assert.equal(watchdog.needs, undefined);
  assert.deepEqual(workflow.jobs.ci.needs, [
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
    "rune",
    "windows-changes",
    "rune-windows",
  ]);

  const workerImage = parse(
    readFileSync(new URL("../../.github/workflows/worker-image.yml", import.meta.url), "utf8"),
  );
  const pushStep = workerImage.jobs.build.steps.find(({ id }) => id === "push");
  assert.equal(pushStep.env.UPDATE_CACHE, "${{ github.ref == 'refs/heads/main' }}");
});

test("the watchdog retries a failed jobs poll and cancels only on evidence of queued jobs", () => {
  const watchdog = workflow.jobs.watchdog;
  const script = watchdog.steps[0].run;
  // The last poll and the cancel must fit even if both time out.
  const calls = script.split("\n").filter((line) => /\bgh api\b/u.test(line));
  const limits = calls.map((line) => {
    const [, kill, limit] = line.match(/\btimeout -k (\d+) (\d+) gh api /u) ?? [];
    assert.ok(limit, `unbounded gh call: ${line}`);
    return Number(kill) + Number(limit);
  });
  assert.equal(limits.length, 2);
  const deadline = Number(script.match(/SECONDS >= (\d+)/u)[1]);
  const interval = Number(script.match(/sleep (\d+)/u)[1]);
  assert.ok(deadline + interval + limits[0] + limits[1] < watchdog["timeout-minutes"] * 60 - 30);

  // The last response repeats once the list runs out.
  const runWatchdog = (responses, pollSeconds = 0) => {
    const dir = mkdtempSync(join(tmpdir(), "watchdog-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      // Unsetting SECONDS turns off Bash's wall clock so polls advance time deterministically.
      const clock = `unset SECONDS; SECONDS=0; sleep() { SECONDS=$((SECONDS + ${pollSeconds})); }\n`;
      writeFileSync(
        join(bin, "timeout"),
        '#!/bin/sh\nwhile [ "$1" = -k ]; do shift 2; done\nshift\nexec "$@"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
set -euo pipefail
if [ "$2" = "-X" ]; then echo "$*" >>"${dir}/cancel"; exit 0; fi
n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"${dir}/count"
line=$(sed -n "\${n}p" "${dir}/responses")
[ -n "$line" ] || line=$(tail -n 1 "${dir}/responses")
if [ "$line" = fail ]; then
  printf '2 1 test (ser'
  echo "gh: Server Error (HTTP 502)" >&2
  exit 1
fi
jq -r "$4" <<<"$line"
`,
        { mode: 0o755 },
      );
      const lines = responses.map((jobs) => (jobs === "fail" ? jobs : JSON.stringify({ jobs })));
      writeFileSync(join(dir, "responses"), `${lines.join("\n")}\n`);
      const result = spawnSync("bash", ["-c", clock + script], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "basaltbytes/usine",
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
      });
      return {
        status: result.status,
        stdout: result.stdout,
        polls: Number(readFileSync(join(dir, "count"), "utf8")),
        cancelled: existsSync(join(dir, "cancel")),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const active = { name: "test (web)", status: "in_progress", runner_id: 1 };
  const finished = { ...active, status: "completed" };
  const queued = [
    { name: "static", status: "queued", runner_id: 0 },
    { name: "test (server)", status: "queued", runner_id: null },
  ];
  const recovered = runWatchdog(["fail", "fail", [active]]);
  assert.equal(recovered.status, 0);
  assert.equal(recovered.polls, 3);
  assert.equal(recovered.cancelled, false);
  assert.match(recovered.stdout, /All jobs have started\./);

  const unreachable = runWatchdog(["fail"]);
  assert.equal(unreachable.status, 0);
  assert.equal(unreachable.polls, 24);
  assert.equal(unreachable.cancelled, false);
  assert.match(unreachable.stdout, /^::warning::/m);

  const stuck = runWatchdog([[...queued, finished, { name: "watchdog", status: "in_progress" }]]);
  assert.equal(stuck.polls, 24);
  assert.equal(stuck.cancelled, true);
  assert.match(stuck.stdout, /^::notice::.*ubuntu-latest.*: static, test \(server\)$/m);

  const draining = runWatchdog([...Array(24).fill([...queued, active]), [...queued, finished]]);
  assert.equal(draining.cancelled, true);
  assert.equal(draining.polls, 25);

  const busy = [...queued, { name: "flake (node)", status: "in_progress", runner_id: 4 }];
  const deadlineReached = runWatchdog([busy], 30);
  assert.equal(deadlineReached.polls, 44);
  assert.equal(deadlineReached.cancelled, true);
  assert.match(deadlineReached.stdout, /^::notice::.*ubuntu-latest.*: static, test \(server\)$/m);

  const lastPoll = runWatchdog([busy]);
  assert.equal(lastPoll.polls, 88);
  assert.equal(lastPoll.cancelled, true);

  const failedAtDeadline = runWatchdog([...Array(43).fill(busy), "fail"], 30);
  assert.equal(failedAtDeadline.status, 0);
  assert.equal(failedAtDeadline.polls, 44);
  assert.equal(failedAtDeadline.cancelled, false);

  const hostedOnly = [{ name: "packed", status: "in_progress" }];
  const missingAtDeadline = runWatchdog([...Array(43).fill(busy), hostedOnly], 30);
  assert.equal(missingAtDeadline.status, 0);
  assert.equal(missingAtDeadline.polls, 44);
  assert.equal(missingAtDeadline.cancelled, false);

  for (const [reason, jobs] of [
    ["a hosted job is queued", [...queued, { name: "packed", status: "queued", runner_id: 0 }]],
    ["a queued job has a runner", [...queued, { ...active, status: "queued" }]],
    ["a job is waiting for approval", [...queued, { ...active, status: "waiting", runner_id: 0 }]],
    ["no ephemeral jobs are listed", [{ name: "packed", status: "completed" }]],
  ]) {
    const result = runWatchdog([...Array(24).fill(jobs), [finished]]);
    assert.equal(result.status, 0, reason);
    assert.equal(result.cancelled, false, reason);
    assert.equal(result.polls, 25, reason);
  }

  // A stale poll could cancel a job that picked up a runner in the meantime.
  const started = runWatchdog([...Array(23).fill(queued), "fail", [active]]);
  assert.equal(started.cancelled, false);
  assert.equal(started.polls, 25);
});

test("only the watchdog's first cancellation retries failed CI jobs on hosted runners", () => {
  const retry = parse(readFileSync(new URL(".github/workflows/ci-rerun.yml", root), "utf8"));
  assert.deepEqual(retry.on, {
    workflow_run: { workflows: [workflow.name], types: ["completed"] },
  });
  assert.deepEqual(retry.permissions, { actions: "write", checks: "read" });
  const job = retry.jobs.rerun;
  assert.match(job.if, /github\.event\.workflow_run\.conclusion == 'cancelled'/u);
  assert.match(job.if, /github\.event\.workflow_run\.run_attempt == 1\b/u);
  assert.match(
    job.if,
    /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/u,
  );
  assert.equal(job.steps.length, 1, "the privileged workflow runs without checking out PR code");
  const [step] = job.steps;
  assert.equal(step.env.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
  assert.equal(step.env.RUN_ID, "${{ github.event.workflow_run.id }}");

  const watchdog = { name: "watchdog", id: 8, conclusion: "cancelled" };
  const jobs = [
    watchdog,
    { name: "test (server)", conclusion: "cancelled", runner_id: 0 },
    { name: "static", conclusion: "success" },
    { name: "latency", conclusion: "skipped" },
    { name: "ci", conclusion: "failure" },
  ];
  const notice = workflow.jobs.watchdog.steps[0].run.match(/::notice::(.*)\$queued/u)[1];
  const request = { message: notice + "test (server)" };
  const bot = { message: "The run was canceled by @github-actions[bot]." };
  const runRetry = ({
    attempt = 1,
    results = jobs,
    annotations = [bot, request],
    webAnnotationPages = [[bot]],
  } = {}) => {
    const stub = `
      gh() {
        case "$*" in
          "api repos/org/repo/actions/runs/42/attempts/1/jobs?per_page=100") echo "$JOBS" ;;
          "api repos/org/repo/check-runs/8/annotations") echo "$ANNOTATIONS" ;;
          "api --paginate repos/org/repo/check-runs/9/annotations") echo '[]' ;;
          "api --paginate repos/org/repo/check-runs/10/annotations") echo "$WEB_ANNOTATIONS" ;;
          "api repos/org/repo/actions/runs/42") echo "$CURRENT" ;;
          "run rerun "*) echo "$*" ;;
          *) echo "Unexpected gh command: $*" >&2; return 1 ;;
        esac
      }
    `;
    const result = spawnSync("bash", ["-c", stub + step.run], {
      env: {
        ...process.env,
        RUN_ID: "42",
        GITHUB_REPOSITORY: "org/repo",
        JOBS: JSON.stringify({ jobs: results }),
        ANNOTATIONS: JSON.stringify(annotations),
        WEB_ANNOTATIONS: webAnnotationPages.map((page) => JSON.stringify(page)).join("\n"),
        CURRENT: JSON.stringify({ run_attempt: attempt, conclusion: "cancelled" }),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const rerun = (options) =>
    runRetry(options)
      .split("\n")
      .filter((line) => line.startsWith("run rerun "));

  assert.deepEqual(rerun(), ["run rerun 42 --failed --repo org/repo"]);
  assert.deepEqual(rerun({ attempt: 2 }), []);
  assert.deepEqual(rerun({ annotations: [bot] }), []);
  assert.deepEqual(
    rerun({ annotations: [request, { message: "The run was canceled by @user." }] }),
    [],
  );
  const missingWatchdog = runRetry({ results: jobs.slice(1) });
  assert.match(missingWatchdog, /Skipping retry because the run has no watchdog job/);
  assert.doesNotMatch(missingWatchdog, /^run rerun /m);
  const interrupted = [
    { name: "flake (node)", id: 9, conclusion: "cancelled", runner_id: 4 },
    { name: "test (web)", id: 10, conclusion: "cancelled", runner_id: 5 },
  ];
  const atDeadline = [...jobs, ...interrupted];
  assert.deepEqual(rerun({ results: atDeadline }), ["run rerun 42 --failed --repo org/repo"]);
  const timeout = {
    message: "The job running on runner 5 has exceeded the maximum execution time of 15 minutes.",
  };
  const warnings = Array(30).fill({ message: "Warning" });
  assert.deepEqual(
    rerun({ results: atDeadline, webAnnotationPages: [warnings, [timeout]] }),
    [],
    "a job timeout on the second annotation page blocks the retry",
  );
  assert.deepEqual(rerun({ results: [watchdog, ...interrupted] }), []);
  assert.deepEqual(
    rerun({ results: [...atDeadline, { name: "packed", conclusion: "failure" }] }),
    [],
  );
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

test("static checks have the merge base and run after the script tests", () => {
  const steps = workflow.jobs.static.steps;
  assert.equal(steps[0].with["fetch-depth"], 0);
  const scripts = steps.findIndex(({ run }) => run === "pnpm test:scripts");
  assert.ok(scripts >= 0);
  const checks = steps.findIndex(({ run }) => run === "node scripts/ci/static-checks.mjs");
  assert.ok(checks > scripts);
});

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

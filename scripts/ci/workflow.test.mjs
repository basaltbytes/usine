import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const workflowText = readFileSync(
  new URL("../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const workflow = parse(workflowText);
const root = new URL("../../", import.meta.url);
const testTasks = (plan) =>
  plan.tasks.filter(({ task }) => task === "test").map(({ taskId }) => taskId);

test("browser test jobs use preinstalled matching Playwright browsers and bounded execution", () => {
  const job = workflow.jobs.test;
  assert.ok(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 15);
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
      assert.ok(step["timeout-minutes"] > 0 && step["timeout-minutes"] <= 10);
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
  const turboSteps = Object.entries(workflow.jobs).flatMap(([name, job]) =>
    (job.steps ?? [])
      .filter(({ with: inputs }) => inputs?.path === ".turbo")
      .map((step) => ({ name, step })),
  );
  const restores = turboSteps.filter(({ step }) => step.uses.startsWith("actions/cache/restore@"));
  assert.deepEqual(restores.map(({ name }) => name).sort(), ["latency", "static", "test"]);
  for (const { step } of restores) {
    assert.equal(step.with.key, "turbo-builds-${{ runner.os }}-${{ github.sha }}");
    assert.equal(step.with["restore-keys"].trim(), "turbo-builds-${{ runner.os }}-");
  }
  const saves = turboSteps.filter(({ step }) => step.uses.startsWith("actions/cache/save@"));
  assert.deepEqual(
    saves.map(({ name }) => name),
    ["static"],
  );
  const steps = workflow.jobs.static.steps;
  const save = steps.indexOf(saves[0].step);
  const pruneStep = steps.findIndex(({ run }) => run === "node scripts/ci/turbo-cache.mjs prune");
  assert.ok(pruneStep >= 0 && pruneStep === save - 1);
  assert.equal(steps[pruneStep].if, saves[0].step.if);
  assert.match(saves[0].step.if, /github\.ref == 'refs\/heads\/main'/u);
  for (const name of ["static", "test"]) {
    const jobSteps = workflow.jobs[name].steps;
    const lastTurbo = jobSteps.findLastIndex(({ run }) =>
      /pnpm (build|check)$|turbo run (build|check|test)/u.test(run ?? ""),
    );
    const verify = jobSteps.findIndex(
      ({ run }) => run === "node scripts/ci/turbo-cache.mjs verify",
    );
    assert.ok(lastTurbo >= 0 && verify > lastTurbo, `${name} verifies after its last turbo run`);
  }
});

test("the static job checks the built web bundle for operator services", () => {
  const steps = workflow.jobs.static.steps;
  const build = steps.findIndex(({ run }) => /^pnpm (?:build|turbo run build\b)/u.test(run ?? ""));
  const bundleCheck = steps.findIndex(({ run }) => run === "node scripts/ci/web-bundle.mjs");
  assert.ok(build >= 0, "the static job builds the workspace");
  assert.ok(bundleCheck > build, "the static job checks the web bundle after build");
  assert.equal(steps[bundleCheck].if, undefined, "the bundle check runs on every event");
});

test("ephemeral GCP runners are scoped to same-repo runs, isolated, and bounded", () => {
  const prepare = workflow.jobs.prepare;
  const trustStep = prepare.steps.find(({ id }) => id === "trust");
  assert.match(
    trustStep.env.IS_SAME_REPO_EVENT,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
  );
  assert.equal(trustStep.env.IS_DEPENDABOT, "${{ github.actor == 'dependabot[bot]' }}");
  assert.equal(trustStep.env.HAS_JIT_TOKEN, "${{ secrets.RUNNER_JIT_TOKEN != '' }}");
  assert.equal(trustStep.env.GCP_PROJECT, "${{ vars.GCP_PROJECT }}");
  assert.equal(trustStep.env.GCP_WIF_PROVIDER, "${{ vars.GCP_WIF_PROVIDER }}");
  assert.equal(trustStep.env.GCP_LAUNCHER_SA, "${{ vars.GCP_LAUNCHER_SA }}");
  assert.equal(trustStep.env.GCP_RUNNER_IMAGE, "${{ vars.GCP_RUNNER_IMAGE }}");
  const provisionStep = prepare.steps.find(({ id }) => id === "provision");
  assert.equal(provisionStep["continue-on-error"], true);
  assert.ok(provisionStep.if.includes("steps.trust.outputs.enabled == 'true'"));
  for (const leg of workflow.jobs.test.strategy.matrix.include) {
    assert.ok(
      prepare.outputs[leg.leg],
      `prepare must expose a runner output for test matrix leg ${leg.leg}`,
    );
  }
  const runTestsStep = workflow.jobs.test.steps.find(({ name }) => name === "Run tests");
  assert.match(
    runTestsStep.env.USINE_SANDBOX_TEST_RUNTIME,
    /matrix\.leg == 'executor' && 'docker'/u,
    "the executor leg runs sandbox container tests on Docker",
  );
  for (const flag of [
    '--image="$GCP_RUNNER_IMAGE"',
    "--network=ci-runners",
    "--subnet=ci-runners-eu-west1",
    "--provisioning-model=SPOT",
    "--max-run-duration=20m",
    "--instance-termination-action=DELETE",
    "--no-service-account",
    "--no-scopes",
    "block-project-ssh-keys=true",
    "ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/actions-runner/hooks/job-started.sh",
  ]) {
    assert.ok(provisionStep.run.includes(flag), `provision step must include ${flag}`);
  }
  assert.ok(
    workflow.jobs.static["runs-on"].includes("needs.prepare.outputs.attempt == github.run_attempt"),
    "static falls back to ubuntu-latest on partial re-runs",
  );
  assert.ok(
    workflow.jobs.test["runs-on"].includes("needs.prepare.outputs.attempt == github.run_attempt"),
    "test falls back to ubuntu-latest on partial re-runs",
  );
  const watchdog = workflow.jobs.watchdog;
  assert.ok(watchdog, "watchdog job exists to bound queued runs");
  assert.ok(watchdog.if.includes("needs.prepare.outputs.any_gcp == 'true'"));
  const cleanup = workflow.jobs.cleanup;
  assert.match(cleanup.if, /^always\(\)/u);
  assert.match(
    cleanup.if,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
  );
  const workerImage = parse(
    readFileSync(new URL("../../.github/workflows/worker-image.yml", import.meta.url), "utf8"),
  );
  const pushStep = workerImage.jobs.build.steps.find(({ id }) => id === "push");
  assert.equal(pushStep.env.UPDATE_CACHE, "${{ github.ref == 'refs/heads/main' }}");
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

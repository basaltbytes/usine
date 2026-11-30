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

/**
 * Evaluates the GitHub Actions expression `source` (with or without `${{ }}`) in `context`. It
 * supports the operators and status functions that ci.yml uses; a missing property is null.
 */
const evaluate = (source, context) => {
  const lookup = (path) =>
    path
      .replace(/\[([a-z_.]+)\]/gu, (_, key) => `.${lookup(key)}`)
      .split(".")
      .reduce((value, key) => value?.[key] ?? null, context);
  const expression = source
    .replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
    .replace(/\b(?:github|vars|needs|runner|matrix)(?:\.[\w-]+|\[[a-z_.]+\])+/gu, (path) =>
      JSON.stringify(lookup(path)),
    );
  const functions = {
    always: () => true,
    cancelled: () => context.cancelled ?? false,
  };
  return new Function(...Object.keys(functions), `return (${expression});`)(
    ...Object.values(functions),
  );
};

const vars = {
  GCP_PROJECT: "usine-ci",
  GCP_WIF_PROVIDER: "projects/1/locations/global/workloadIdentityPools/github/providers/usine",
  GCP_LAUNCHER_SA: "ci-runner-launcher@usine-ci.iam.gserviceaccount.com",
};
const gcpJobs = ["runners", "cleanup"];

test("only main pushes and dispatches on main reach the GCP credentials", () => {
  const { runners } = workflow.jobs;
  const trusted = (github, variables = vars) => evaluate(runners.if, { github, vars: variables });
  const main = { ref: "refs/heads/main", repository: "basaltbytes/usine" };
  assert.equal(trusted({ ...main, event_name: "push" }), true);
  assert.equal(trusted({ ...main, event_name: "workflow_dispatch" }), true);
  // An unset repository variable is an empty string.
  assert.equal(trusted({ ...main, event_name: "push" }, { GCP_PROJECT: "" }), false);
  for (const github of [
    // Same-repo and fork pull requests run the workflow file of their head.
    { ref: "refs/pull/1530/merge", event_name: "pull_request" },
    { ref: "refs/heads/main", event_name: "pull_request" },
    { ref: "refs/heads/feature", event_name: "workflow_dispatch" },
    { ref: "refs/heads/feature", event_name: "push" },
  ]) {
    assert.equal(trusted(github), false, JSON.stringify(github));
  }
  // The environment's deployment branch policy is what stops a pull request that edits this file.
  for (const name of gcpJobs) assert.equal(workflow.jobs[name].environment, "ci-runners");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const text = JSON.stringify(job);
    if (gcpJobs.includes(name)) continue;
    assert.doesNotMatch(text, /secrets\.(?!GITHUB_TOKEN)/u, `${name} reads no repository secret`);
    assert.doesNotMatch(text, /id-token/u, `${name} gets no OIDC token`);
    assert.doesNotMatch(text, /google-github-actions/u, `${name} doesn't use GCP`);
  }
  assert.equal(workflow.on.pull_request_target, undefined, "it would trust fork code");
});

test("a GCP outage or a missing setting falls back to ubuntu-latest instead of failing CI", () => {
  const steps = workflow.jobs.runners.steps;
  const step = (id) => steps.find((candidate) => candidate.id === id);
  for (const id of ["auth", "gcloud", "provision"]) {
    assert.equal(step(id)["continue-on-error"], true, `${id} fails soft`);
  }
  assert.equal(step("gcloud").if, "steps.auth.outcome == 'success'");
  assert.equal(step("provision").if, "steps.gcloud.outcome == 'success'");
  assert.equal(step("provision").run, "node scripts/ci/gcp-runners.mjs provision");
  for (const job of Object.values(workflow.jobs)) {
    for (const { uses, with: inputs } of job.steps ?? []) {
      if (uses?.startsWith("google-github-actions/setup-gcloud@")) {
        assert.match(String(inputs?.version), /^\d+\.\d+\.\d+$/u, "gcloud is pinned");
      }
    }
  }
  for (const name of ["static", "test"]) {
    const job = workflow.jobs[name];
    assert.deepEqual(job.needs, ["runners"]);
    for (const result of ["success", "failure", "skipped"]) {
      const context = { needs: { runners: { result } } };
      assert.equal(evaluate(job.if, context), true, `${name} runs when runners is ${result}`);
    }
    assert.equal(evaluate(job.if, { cancelled: true }), false);
  }
});

test("a job runs on its own VM only in the attempt that created it", () => {
  const labels = Object.fromEntries(
    ["static", "web", "server", "engine", "rest"].map((leg) => [leg, `ci-7-1-${leg}`]),
  );
  const runsOn = (job, leg, outputs, attempt) =>
    evaluate(job["runs-on"], {
      github: { run_attempt: attempt },
      matrix: { leg },
      needs: { runners: { outputs } },
    });
  const jobs = [
    [workflow.jobs.static, "static"],
    ...workflow.jobs.test.strategy.matrix.include.map(({ leg }) => [workflow.jobs.test, leg]),
  ];
  for (const [job, leg] of jobs) {
    assert.equal(runsOn(job, leg, { attempt: "1", ...labels }, "1"), labels[leg], leg);
    // "Re-run failed jobs" keeps the runners job's outputs, and the runner of each label is gone.
    assert.equal(runsOn(job, leg, { attempt: "1", ...labels }, "2"), "ubuntu-latest", leg);
    assert.equal(runsOn(job, leg, { attempt: "1" }, "1"), "ubuntu-latest", `${leg} without VM`);
    assert.equal(runsOn(job, leg, {}, "1"), "ubuntu-latest", `${leg} on a pull request`);
  }
});

test("Turbo and Vitest use more workers on runner VMs only", () => {
  const concurrency = (job, environment, step) =>
    evaluate(step.env.TURBO_CONCURRENCY, { runner: { environment } });
  const staticSteps = workflow.jobs.static.steps.filter(({ run }) =>
    ["pnpm build", "pnpm check"].includes(run),
  );
  assert.equal(staticSteps.length, 2, "the static job runs the root build and check scripts");
  for (const step of staticSteps) {
    assert.equal(concurrency(workflow.jobs.static, "github-hosted", step), "1");
    assert.equal(concurrency(workflow.jobs.static, "self-hosted", step), "4");
  }
  const scripts = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).scripts;
  for (const name of ["build", "check"]) {
    assert.match(scripts[name], /turbo run \w+ --concurrency=\$\{TURBO_CONCURRENCY:-1\}/u);
  }
  const step = workflow.jobs.test.steps.find(({ name }) => name === "Run tests");
  for (const matrix of workflow.jobs.test.strategy.matrix.include) {
    const env = (environment) =>
      Object.fromEntries(
        Object.entries(step.env).map(([key, value]) => [
          key,
          evaluate(value, { runner: { environment }, matrix }),
        ]),
      );
    assert.equal(env("github-hosted").TURBO_CONCURRENCY, "1", matrix.leg);
    assert.equal(env("github-hosted").VITEST_MAX_WORKERS, "", matrix.leg);
    assert.equal(env("self-hosted").TURBO_CONCURRENCY, matrix.gcp_concurrency, matrix.leg);
    assert.equal(env("self-hosted").VITEST_MAX_WORKERS, matrix.gcp_vitest_workers, matrix.leg);
  }
});

test("cleanup deletes the run attempt's VMs after every job that runs on them, whatever the results", () => {
  const { cleanup } = workflow.jobs;
  const onVms = Object.entries(workflow.jobs)
    .filter(([, job]) => String(job["runs-on"]).includes("needs.runners.outputs"))
    .map(([name]) => name);
  assert.deepEqual(onVms.sort(), ["static", "test"]);
  assert.deepEqual([...cleanup.needs].sort(), ["runners", ...onVms].sort());
  for (const result of ["success", "failure", "cancelled"]) {
    const context = { needs: { runners: { result } }, cancelled: result === "cancelled" };
    assert.equal(evaluate(cleanup.if, context), true, result);
  }
  assert.equal(evaluate(cleanup.if, { needs: { runners: { result: "skipped" } } }), false);
  assert.equal(cleanup.steps.at(-1).run, "node scripts/ci/gcp-runners.mjs cleanup");
});

test("the CI aggregate needs every job but cleanup", () => {
  const jobs = Object.keys(workflow.jobs).filter((name) => !["ci", "cleanup"].includes(name));
  assert.deepEqual([...workflow.jobs.ci.needs].sort(), jobs.sort());
  assert.equal(workflow.jobs.ci.if, "always()");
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

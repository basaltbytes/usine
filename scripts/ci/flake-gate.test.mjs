import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { timingFixture } from "./timing-fixture.mjs";
import { legPackages, parseShare, repeatGate, runBudget } from "./flake-gate.mjs";
import { vitestPackages } from "./test-tags.mjs";

test("the three legs partition the Vitest packages", () => {
  const names = (packages) => packages.map(({ manifest }) => manifest.name).sort();
  assert.deepEqual(names(legPackages("web")), ["@usine/web"]);
  assert.deepEqual(names(legPackages("server")), ["@usine/server"]);
  assert.deepEqual(names(["web", "server", "node"].flatMap(legPackages)), names(vitestPackages()));
});

test("the gate stops on the first failure and names run 3 and the failing test", (t) => {
  const { cwd, pkg, git, run } = timingFixture(t);
  writeFileSync(join(pkg, "unchanged.test.mjs"), 'throw new Error("unchanged file ran")');
  git("add", "packages/example/unchanged.test.mjs");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(
    join(pkg, "changed.test.mjs"),
    `
    import { it, expect } from "vitest";
    import { appendFileSync, readFileSync } from "node:fs";
    it("fails on the third attempt", { tags: ["timing"] }, () => {
      appendFileSync("count", "x");
      expect(readFileSync("count", "utf8")).not.toBe("xxx");
    });
    it("untagged", () => { throw new Error("untagged test ran"); });
  `,
  );
  mkdirSync(join(pkg, "test/integration"));
  writeFileSync(join(pkg, "test/integration/live.test.mjs"), 'throw new Error("live test ran")');
  git("add", "packages/example/changed.test.mjs", "packages/example/test/integration");
  git("commit", "-qm", "add test");
  // Only the dependency build is a stub. Run the fixture with the installed Vitest.
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$1" = turbo ]; then echo "$@" > build; exit 0; fi
PATH="\${PATH#*:}" exec pnpm "$@"
`,
    { mode: 0o755 },
  );
  assert.equal(run("./flake-gate.mjs", "web").status, 0);
  const result = run("./flake-gate.mjs", "node");
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 1, log);
  assert.match(log, /run 3/iu);
  assert.match(log, /fails on the third attempt/u);
  assert.match(readFileSync(join(cwd, "build"), "utf8"), /--filter=example\^\.\.\./u);
  assert.equal(readFileSync(join(pkg, "count"), "utf8"), "xxx");
});

test("the gate skips only timing and git tag changes and repeats other edits", (t) => {
  const { cwd, pkg, git, run } = timingFixture(t);
  const added = join(pkg, "test/added.test.mjs");
  const removed = join(pkg, "test/removed.test.mjs");
  const other = join(pkg, "test/other.test.mjs");
  const edited = join(pkg, "test/edited test.test.mjs");
  const tag = "// @module-tag git\n// @module-tag timing\n";
  const source = 'import { it } from "vitest";\nit("runs", () => {});\n';
  writeFileSync(added, source);
  writeFileSync(removed, tag + source);
  writeFileSync(other, source);
  writeFileSync(edited, source);
  git("add", "packages/example/test");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(added, tag + source);
  writeFileSync(removed, source);
  git("commit", "-qam", "change tags");
  writeFileSync(join(cwd, "pnpm"), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const skipped = run("./flake-gate.mjs", "node");
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /No changed test files/u);

  writeFileSync(edited, tag + source.replace("runs", "edited"));
  writeFileSync(other, "// @module-tag github\n" + source);
  git("commit", "-qam", "tag and edit a test");
  const mixed = run("./flake-gate.mjs", "node");
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.match(mixed.stdout, /edited test\.test\.mjs/u);
  assert.match(mixed.stdout, /other\.test\.mjs/u);
  assert.doesNotMatch(mixed.stdout, /(?:added|removed)\.test\.mjs/u);
});

test("fast tests run ten times idle and ten times with a worker per CPU, in one job or in three", (t) => {
  const { cwd, git, run } = timingFixture(t);
  const web = join(cwd, "apps/web");
  mkdirSync(web);
  writeFileSync(
    join(web, "package.json"),
    JSON.stringify({ name: "web", scripts: { test: "vitest run" } }),
  );
  git("commit", "--allow-empty", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const pkg of ["apps/web", "packages/example"])
    writeFileSync(join(cwd, pkg, "changed.test.mjs"), "// @module-tag timing\n");
  git("add", "apps/web", "packages/example/changed.test.mjs");
  git("commit", "-qm", "add tests");
  writeFileSync(join(cwd, "pnpm"), '#!/bin/sh\nif [ "$1" != turbo ]; then echo test; fi\n', {
    mode: 0o755,
  });
  for (const [args, idle, loaded] of [
    [["node"], 10, 10],
    // CI passes an empty share for a leg that is one job.
    [["node", ""], 10, 10],
    [["web", "1/3"], 5, 3],
    [["web", "2/3"], 5, 2],
    [["web", "3/3"], 0, 5],
  ]) {
    const result = run("./flake-gate.mjs", ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout.trim().split("\n"),
      Array.from({ length: idle + loaded }, (_, i) => {
        const load = i < idle ? "idle" : `under load, ${availableParallelism()} workers`;
        return [`Run ${i + 1} of ${idle + loaded} (${load})`, "test"];
      }).flat(),
      args.join(" "),
    );
  }
});

const minute = 60 * 1000;
const gateStart = 60 * minute;

test("the budget uses the slowest run even after a faster run", () => {
  const remainingRuns = runBudget(gateStart);
  assert.equal(remainingRuns(gateStart + 3 * minute), 4);
  assert.equal(remainingRuns(gateStart + 4 * minute), 3);
});

const timedRuns = async (t, minutes, share) => {
  const { cwd } = timingFixture(t);
  const summary = join(cwd, "summary");
  writeFileSync(summary, "");
  let time = gateStart;
  const runs = [];
  await repeatGate(
    share ? "web" : "node",
    (number, underLoad) => {
      runs.push(`${number} ${underLoad ? "loaded" : "idle"}`);
      time += minutes(number, underLoad) * minute;
    },
    { share: parseShare(share), summary, now: () => time },
  );
  return { runs, summary: readFileSync(summary, "utf8") };
};

test("the gate runs at least three times even when each run takes eight minutes", async (t) => {
  const { runs, summary } = await timedRuns(t, () => 8);
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 loaded"]);
  assert.match(summary, /node.*3 of 20 times.*2 idle, 1 under load/u);
});

test("the gate cuts back when runs slow down under load", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number <= 3 ? 2.5 : 3.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 loaded", "5 loaded"]);
  assert.match(summary, /node.*5 of 20 times.*3 idle, 2 under load/u);
});

test("the gate reserves one loaded run even if an idle run exhausts the budget", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number === 4 ? 14 : 0.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 idle", "5 loaded"]);
  assert.match(summary, /node.*5 of 20 times.*4 idle, 1 under load/u);
});

const counts = (runs) => {
  const loaded = runs.filter((run) => run.endsWith("loaded")).length;
  return { idle: runs.length - loaded, loaded };
};

// Gives the nth idle run and the nth run under load of a job their seconds. The last value repeats.
const secondsPerRun = (idle, loaded) => {
  const next = { idle: 0, loaded: 0 };
  return (_, underLoad) => {
    const load = underLoad ? "loaded" : "idle";
    const seconds = underLoad ? loaded : idle;
    return seconds[Math.min(next[load]++, seconds.length - 1)] / 60;
  };
};

const sharedCounts = async (t, idle, loaded) => {
  const runs = [];
  for (const share of ["1/3", "2/3", "3/3"])
    runs.push(...(await timedRuns(t, secondsPerRun(idle, loaded), share)).runs);
  return counts(runs);
};

test("three shares lose no repeat when one job fits all 20", async (t) => {
  // Seconds of the idle runs and of the runs under load in each job.
  for (const [idle, loaded] of [
    [[45], [45]],
    [[30], [58]],
    [[5], [80]],
    [[20], [60, 60, 60, 70]],
    [[15], [75, 60]],
    [[45, 5], [81]],
  ]) {
    const message = `${idle} seconds idle, ${loaded} under load`;
    const single = await timedRuns(t, secondsPerRun(idle, loaded));
    assert.deepEqual(counts(single.runs), { idle: 10, loaded: 10 }, message);
    assert.deepEqual(await sharedCounts(t, idle, loaded), { idle: 10, loaded: 10 }, message);
  }
});

test("the budget cuts three shares to the count of one job when all runs take equally long", async (t) => {
  for (const [seconds, idle, loaded] of [
    [48, 9, 9],
    [60, 8, 7],
    [100, 5, 4],
    [120, 4, 3],
    [480, 2, 1],
  ]) {
    const single = await timedRuns(t, secondsPerRun([seconds], [seconds]));
    assert.deepEqual(counts(single.runs), { idle, loaded }, `${seconds} seconds`);
    const shared = await sharedCounts(t, [seconds], [seconds]);
    assert.deepEqual(shared, { idle, loaded }, `${seconds} seconds`);
  }
});

test("a share keeps the runs it completed when a slow run cuts the plan below them", async (t) => {
  const slowIdle = await timedRuns(t, secondsPerRun([30, 300], [300]), "1/3");
  assert.deepEqual(slowIdle.runs, ["1 idle", "2 idle"]);
  assert.match(slowIdle.summary, /web 1\/3.*2 of 8 times \(2 idle, 0 under load\)/u);
  const slowLoaded = await timedRuns(t, secondsPerRun([40], [140]), "1/3");
  assert.deepEqual(counts(slowLoaded.runs), { idle: 5, loaded: 1 });
  assert.match(slowLoaded.summary, /web 1\/3.*6 of 8 times \(5 idle, 1 under load\)/u);
});

test("the gate rejects an unknown share even without changed tests", (t) => {
  const { git, run } = timingFixture(t);
  git("commit", "--allow-empty", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const share of ["0/3", "4/3", "1/2", "1/11", "1", "1/3/3", "01/3", "toString"]) {
    const result = run("./flake-gate.mjs", "web", share);
    assert.equal(result.status, 1, share);
    assert.match(result.stderr, /Invalid share/u, share);
  }
});

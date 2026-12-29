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
    [["web", "1/3"], 4, 3],
    [["web", "2/3"], 6, 0],
    [["web", "3/3"], 0, 7],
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
  assert.match(summary, /node.*3 times instead of 20.*2 idle, 1 under load/u);
});

test("the gate cuts back when runs slow down under load", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number <= 3 ? 2.5 : 3.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 loaded", "5 loaded"]);
  assert.match(summary, /node.*5 times instead of 20.*3 idle, 2 under load/u);
});

test("the gate reserves one loaded run even if an idle run exhausts the budget", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number === 4 ? 14 : 0.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 idle", "5 loaded"]);
  assert.match(summary, /node.*5 times instead of 20.*4 idle, 1 under load/u);
});

const counts = (runs) => {
  const loaded = runs.filter((run) => run.endsWith("loaded")).length;
  return { idle: runs.length - loaded, loaded };
};

test("three shares together run as often as one job, idle and under load", async (t) => {
  // Minutes per idle run and per run under load, then the runs of one job.
  for (const [idleMinutes, loadedMinutes, idle, loaded] of [
    [0.75, 0.75, 10, 10],
    [0.8, 0.8, 9, 9],
    [1, 1, 8, 7],
    [2, 2, 4, 3],
    [8, 8, 2, 1],
    // The idle runs leave time for ten runs under load, although each takes longer.
    [0.5, 58 / 60, 10, 10],
    // Share 1 takes more, then fewer, than its three runs under load.
    [5 / 60, 80 / 60, 10, 10],
    [0.5, 100 / 60, 10, 6],
    [1, 2, 8, 3],
    [100 / 60, 200 / 60, 5, 2],
  ]) {
    const message = `${idleMinutes} minutes idle, ${loadedMinutes} under load`;
    const minutes = (_, underLoad) => (underLoad ? loadedMinutes : idleMinutes);
    const single = await timedRuns(t, minutes);
    assert.deepEqual(counts(single.runs), { idle, loaded }, message);
    const shares = [];
    for (const share of ["1/3", "2/3", "3/3"]) shares.push(await timedRuns(t, minutes, share));
    assert.deepEqual(counts(shares.flatMap(({ runs }) => runs)), { idle, loaded }, message);
  }
});

test("the summary shows the runs that share 1 takes over from share 3", async (t) => {
  const minutes = (_, underLoad) => (underLoad ? 80 : 5) / 60;
  const first = await timedRuns(t, minutes, "1/3");
  assert.match(first.summary, /web 1\/3.*9 times instead of 7 \(4 idle, 5 under load\)/u);
  const third = await timedRuns(t, minutes, "3/3");
  assert.match(third.summary, /web 3\/3.*5 times instead of 7 \(0 idle, 5 under load\)/u);
});

test("the gate rejects a share that would lose or repeat runs", () => {
  for (const share of ["0/3", "4/3", "1/2", "1/11", "1", "1/3/3", "01/3", "toString"])
    assert.throws(() => parseShare(share), /Invalid share/u, share);
});

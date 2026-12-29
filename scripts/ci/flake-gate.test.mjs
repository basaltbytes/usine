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

test("a fast leg runs ten times idle and ten times with a worker per CPU", (t) => {
  const { cwd, pkg, git, run } = timingFixture(t);
  git("commit", "--allow-empty", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(pkg, "test/changed.test.mjs"), '// @module-tag timing\nimport "vitest";\n');
  git("add", "packages/example/test");
  git("commit", "-qm", "add test");
  writeFileSync(join(cwd, "pnpm"), '#!/bin/sh\nif [ "$1" != turbo ]; then echo test; fi\n', {
    mode: 0o755,
  });
  const result = run("./flake-gate.mjs", "node");
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.deepEqual(
    lines,
    Array.from({ length: 20 }, (_, i) => {
      const load = i < 10 ? "idle" : `under load, ${availableParallelism()} workers`;
      return [`Run ${i + 1} of 20 (${load})`, "test"];
    }).flat(),
  );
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
      time += minutes(number) * minute;
    },
    { share: parseShare(share), summary, now: () => time },
  );
  return { runs, summary: readFileSync(summary, "utf8") };
};

const timedShares = (t, minutes) =>
  Promise.all(["1/3", "2/3", "3/3"].map((share) => timedRuns(t, () => minutes, share)));

const loads = (shares) =>
  shares.map(({ runs }) => {
    const loaded = runs.filter((run) => run.endsWith("loaded")).length;
    return `${runs.length - loaded} idle, ${loaded} loaded`;
  });

test("the gate runs at least three times even when each run takes eight minutes", async (t) => {
  const { runs, summary } = await timedRuns(t, () => 8);
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 loaded"]);
  assert.match(summary, /node.*3 of 20.*2 idle, 1 under load/u);
});

test("the gate cuts back when runs slow down under load", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number <= 3 ? 2.5 : 3.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 loaded", "5 loaded"]);
  assert.match(summary, /node.*5 of 20.*3 idle, 2 under load/u);
});

test("the gate reserves one loaded run even if an idle run exhausts the budget", async (t) => {
  const { runs, summary } = await timedRuns(t, (number) => (number === 4 ? 14 : 0.5));
  assert.deepEqual(runs, ["1 idle", "2 idle", "3 idle", "4 idle", "5 loaded"]);
  assert.match(summary, /node.*5 of 20.*4 idle, 1 under load/u);
});

test("three shares divide the ten idle and ten loaded runs", async (t) => {
  // A run of 45 seconds is the slowest that lets one job fit all 20 in the budget.
  for (const minutes of [0.1, 0.75]) {
    const shares = await timedShares(t, minutes);
    assert.deepEqual(loads(shares), ["4 idle, 3 loaded", "3 idle, 4 loaded", "3 idle, 3 loaded"]);
    assert.deepEqual(
      shares.map(({ summary }) => summary),
      ["", "", ""],
    );
  }
});

test("three shares together run as often as one job when the budget cuts the runs", async (t) => {
  for (const [minutes, total] of [
    [0.8, 18],
    [1, 15],
    [1.5, 10],
    [2, 7],
  ]) {
    const single = await timedRuns(t, () => minutes);
    const shares = await timedShares(t, minutes);
    assert.equal(single.runs.length, total);
    assert.equal(shares.flatMap(({ runs }) => runs).length, total, `${minutes} minutes`);
  }
  const [, second] = await timedShares(t, 1.5);
  assert.match(second.summary, /web 2\/3.*3 of 7 times \(2 idle, 1 under load\)/u);
});

test("each share runs once idle and once under load even when each run takes eight minutes", async (t) => {
  const shares = await timedShares(t, 8);
  assert.deepEqual(loads(shares), Array(3).fill("1 idle, 1 loaded"));
});

test("the gate rejects a share that would lose or repeat runs", () => {
  for (const share of ["0/3", "4/3", "1/0", "1", "1/3/3", "a/b"])
    assert.throws(() => parseShare(share), /Invalid share/u, share);
});

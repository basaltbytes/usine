import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkMutations, mutationTargets } from "./mutation.mjs";

const report = JSON.parse(
  readFileSync(new URL("./fixtures/mutation.json", import.meta.url), "utf8"),
);
const config = "packages/config/src/x.ts";
const core = "packages/core/src/nested/y.ts";
const diff = (path, hunks) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
${hunks}
`;

test("mutates only the new lines of each hunk and runs Vitest once per changed package", async () => {
  const plan = mutationTargets(
    diff(config, "@@ -8,2 +10,5 @@\n@@ -30,2 +32,0 @@") +
      diff(core, "@@ -1 +1 @@\n@@ -9,0 +10,2 @@") +
      diff("packages/config/src/old.ts", "@@ -1,3 +0,0 @@") +
      diff("packages/agents/src/x.ts", "@@ -1 +1 @@") +
      diff("packages/core/src-extra/x.ts", "@@ -1 +1 @@") +
      diff("packages/config/src/README.md", "@@ -1 +1 @@"),
  );
  const calls = [];
  const result = await checkMutations(plan, (options) => {
    calls.push(options);
    return report;
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].mutate, ["packages/config/src/x.ts:10-14"]);
  assert.deepEqual(calls[1].mutate, [`${core}:1-1`, `${core}:10-11`]);
  assert.deepEqual(
    calls.map(({ vitest }) => vitest.dir),
    ["packages/config", "packages/core"],
  );
  for (const options of calls) {
    assert.equal(options.testRunner, "vitest");
    assert.equal(options.coverageAnalysis, "perTest");
    assert.deepEqual(options.reporters, ["json"]);
  }
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.annotations, [
    "::error file=packages/config/src/x.ts,line=14::ConditionalExpression survived: false",
  ]);
  assert.match(result.summary, /\| @usine\/config \| 2 \| 1 \| 1 \| 0 \| 0 \| \d+\.\d\d \|/u);
  assert.match(result.summary, /\| @usine\/core \| 0 \|/u);
});

test("an uncovered mutant alone fails the job and identifies the changed line", async () => {
  const plan = mutationTargets(diff(config, "@@ -20 +20 @@"));
  const result = await checkMutations(plan, () => report);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.annotations, [
    "::error file=packages/config/src/x.ts,line=20::EqualityOperator not covered: n >= 3",
  ]);
  assert.match(result.summary, /\| @usine\/config \| 1 \| 0 \| 0 \| 1 \| 0 \|/u);
});

test("the job passes when changed mutants are killed or time out", async () => {
  const plan = mutationTargets(diff(config, "@@ -10 +10 @@\n@@ -21 +21 @@"));
  const result = await checkMutations(plan, () => report);
  assert.deepEqual(result.annotations, []);
  assert.equal(result.exitCode, 0);
});

test("a deletion-only diff skips Stryker", async () => {
  const plan = mutationTargets(diff(config, "@@ -3,2 +2,0 @@\n-old\n-older"));
  assert.equal((await checkMutations(plan, assert.fail)).exitCode, 0);
});

test("a diff that only changes config tests has no mutation targets", () => {
  const plan = mutationTargets(diff("packages/config/test/config.test.ts", "@@ -1 +1 @@"));
  assert.equal(plan.targets.size, 0);
});

test("each added Stryker disable directive needs a nonempty reason after a colon", async () => {
  const plan = mutationTargets(
    diff(
      core,
      `@@ -4 +4,11 @@
-// Stryker disable all
+// Stryker disable next-line ConditionalExpression
+// Stryker disable all:
+// Stryker disable next-line EqualityOperator: Both inputs are integers.
+// Stryker restore all
+/* Stryker disable next-line all */
+/* Stryker disable all:   */
+/* Stryker disable all */ const x: number = 1;
+/* Stryker disable next-line EqualityOperator: Both inputs are integers. */
+/*
+Stryker disable all */
+/* Stryker disable next-line StringLiteral: probe reason */ /* Stryker disable next-line all */`,
    ),
  );
  const result = await checkMutations(plan, assert.fail);
  assert.equal(result.exitCode, 1);
  const missingReasons = [4, 5, 8, 9, 10, 13, 14];
  assert.equal(result.annotations.length, missingReasons.length);
  for (const [index, line] of missingReasons.entries()) {
    assert.match(result.annotations[index], new RegExp(`line=${line}::.*reason`, "u"));
  }
});

test("the workflow preflight checks committed TypeScript changes against origin/main", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "mutation-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "--quiet");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(cwd, "packages/config/src"), { recursive: true });
  const script = fileURLToPath(new URL("./mutation.mjs", import.meta.url));
  const output = join(cwd, "output");
  const check = () =>
    execFileSync(process.execPath, [script, "--check"], {
      cwd,
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
  writeFileSync(join(cwd, config), "export const n = 1;\n");
  check();
  git("add", config);
  git("commit", "-m", "add config source");
  check();
  assert.equal(readFileSync(output, "utf8"), "changed=false\nchanged=true\n");
  writeFileSync(join(cwd, config), "// Stryker disable next-line ConditionalExpression\n");
  git("commit", "-am", "omit a reason");
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error file=packages\/config\/src\/x.ts,line=1::.*reason/u);
});

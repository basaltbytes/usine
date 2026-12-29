import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gitTestPackages } from "./git-tests.mjs";
import { timingFixture } from "./timing-fixture.mjs";

test("the git test files are the repository's files that have the tag", () => {
  // `git grep` also finds a tagged file that no Vitest package owns, which git-oldest can't run.
  const tagged = execFileSync(
    "git",
    ["grep", "--untracked", "-lE", "^// @module-tag git$", "--", "*.test.*"],
    { encoding: "utf8" },
  );
  const listed = gitTestPackages().flatMap(({ files }) => files);
  assert.deepEqual(listed.sort(), tagged.trim().split("\n").sort());
});

test("only the files tagged git reach Vitest, and the builds run without them", (t) => {
  const { cwd, pkg, run } = timingFixture(t);
  const source = 'import { it } from "vitest";\nit("runs", () => {});\n';
  writeFileSync(join(pkg, "test/tagged.test.mjs"), `// @module-tag git\n${source}`);
  writeFileSync(join(pkg, "test/other.test.mjs"), `// @module-tag github\n${source}`);
  writeFileSync(join(pkg, "test/untagged.test.mjs"), source);
  writeFileSync(join(cwd, "pnpm"), '#!/bin/sh\necho "$@" >> calls\n[ "$3" = build ]\n', {
    mode: 0o755,
  });
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 1, "a failed test run fails the job");
  const [build, tests, ...others] = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n");
  assert.deepEqual(others, []);
  assert.match(build, /^turbo run build /u);
  assert.doesNotMatch(build, / -- /u, "arguments after -- change the hash of the builds");
  assert.match(tests, /^turbo run test --only --filter=example -- \.\/test\/tagged\.test\.mjs --/u);
  assert.match(tests, / --tags-filter=git\b/u);
  assert.doesNotMatch(tests, /other|untagged/u);
});

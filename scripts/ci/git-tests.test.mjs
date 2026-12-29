import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gitTestPackages } from "./git-tests.mjs";
import { timingFixture } from "./timing-fixture.mjs";

test("the git test files are the repository's files that have the tag", () => {
  // `git grep` also finds a tagged file that no Vitest package owns, which git-oldest can't run.
  const tag = "^[[:space:]]*(//|/?[*]+)[[:space:]]*@module-tag[[:space:]]+git([^[:alnum:]_/-]|$)";
  const tagged = execFileSync(
    "git",
    ["grep", "--untracked", "-zlE", tag, "--", "*.test.*", "*.spec.*"],
    { encoding: "utf8" },
  );
  const listed = gitTestPackages().flatMap(({ files }) => files);
  assert.deepEqual(listed.sort(), tagged.split("\0").filter(Boolean).sort());
});

/** A scratch repository whose test files record that Vitest imported them and ran their test. */
const gitFixture = (t) => {
  const { cwd, pkg, addPackage, run } = timingFixture(t);
  // Only the dependency build is a stub. The tests run with the installed Vitest.
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$3" = build ]; then echo "$@" >> builds; exit; fi
[ "$1 $2 $3 $4 $6" = "turbo run test --only --" ] || exit 9
cd "packages/\${5#--filter=}" && shift 6 && PATH="\${PATH#*:}" exec pnpm run test "$@"
`,
    { mode: 0o755 },
  );
  const log = join(cwd, "log");
  const addTest = (folder, file, header = "", body = "") => {
    const path = join(folder, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${header}import { it } from "vitest";
import { appendFileSync } from "node:fs";
const record = (event) => appendFileSync(${JSON.stringify(log)}, event + " ${file}\\n");
record("import");
it("runs", () => { record("run"); ${body} });
`,
    );
  };
  const events = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : []);
  const builds = () => readFileSync(join(cwd, "builds"), "utf8").trim().split("\n");
  return { pkg, addPackage, addTest, run, events, builds };
};

test("git-oldest runs each file tagged git in every package and imports no other file", (t) => {
  const { pkg, addPackage, addTest, run, events, builds } = gitFixture(t);
  const tag = "// @module-tag git\n";
  addTest(pkg, "test/probe.test.ts", tag);
  // Vitest matches the argument test/probe.test.ts by substring, so it also selects these two.
  addTest(pkg, "test/probe.test.tsx");
  addTest(pkg, "test/nested/test/probe.test.ts");
  addTest(pkg, "test/block.spec.ts", "/** @module-tag git */\n");
  addTest(pkg, "test/crlf.test.ts", "// @module-tag git\r\n");
  addTest(pkg, "test/other.test.ts", "// @module-tag github\n");
  addTest(addPackage("second"), "test/second.test.ts", tag);
  // The test script of the package excludes its only tagged file.
  addTest(addPackage("excluded"), "test/integration/live.test.ts", tag);

  const result = run("./git-tests.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = ["block.spec", "crlf.test", "probe.test", "second.test"];
  assert.deepEqual(
    events(),
    ["import", "run"].flatMap((event) => files.map((file) => `${event} test/${file}.ts`)),
  );
  const [build, ...others] = builds();
  assert.deepEqual(others, []);
  for (const name of ["example", "second", "excluded"])
    assert.ok(build.includes(` --filter=${name}^...`), build);
  assert.doesNotMatch(build, / -- /u, "arguments after -- change the hash of the builds");
});

test("a failed git test fails the job after the other packages have run", (t) => {
  const { pkg, addPackage, addTest, run, events } = gitFixture(t);
  const tag = "// @module-tag git\n";
  addTest(pkg, "test/fails.test.ts", tag, 'throw new Error("broken");');
  addTest(addPackage("second"), "test/second.test.ts", tag);
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(events().includes("run test/second.test.ts"), result.stdout);
});

test("git-oldest fails when no file has the git tag", (t) => {
  const { pkg, addTest, run } = gitFixture(t);
  addTest(pkg, "test/untagged.test.ts");
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No test file has \/\/ @module-tag git/u);
});

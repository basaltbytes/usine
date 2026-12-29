import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { timingFixture } from "./timing-fixture.mjs";

/** A scratch repository whose test files record that Vitest imported them and ran their test. */
const gitFixture = (t) => {
  const { cwd, pkg, addPackage, run } = timingFixture(t);
  // Only the dependency build is a stub. The tests run with the installed Vitest.
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$3" = build ]; then echo "$@" >> builds; exit; fi
[ "$1 $2 $3 $4 $6" = "turbo run test --only --" ] || exit 9
cd "packages/\${5##*[=/]}" && shift 6 && PATH="\${PATH#*:}" exec pnpm run test "$@"
`,
    { mode: 0o755 },
  );
  const log = join(cwd, "log");
  const addTest = (folder, file, { header = "", options = "", body = "" } = {}) => {
    const path = join(folder, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${header}import { it } from "vitest";
import { appendFileSync } from "node:fs";
const record = (event) => appendFileSync(${JSON.stringify(log)}, event + " ${file}\\n");
record("import");
it("runs", ${options} () => { record("run"); ${body} });
`,
    );
  };
  const events = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : []);
  const builds = () => readFileSync(join(cwd, "builds"), "utf8").trim().split("\n");
  return { pkg, addPackage, addTest, run, events, builds };
};

test("git-oldest runs each file tagged git in every package and imports no other file", (t) => {
  const { pkg, addPackage, addTest, run, events, builds } = gitFixture(t);
  const tag = { header: "// @module-tag git\n" };
  addTest(pkg, "test/probe.test.ts", tag);
  // Vitest matches the argument test/probe.test.ts by substring, so it also selects these two.
  addTest(pkg, "test/probe.test.tsx");
  addTest(pkg, "test/nested/test/probe.test.ts");
  addTest(pkg, "test/block.spec.ts", { header: "/** @module-tag git */\n" });
  addTest(pkg, "test/crlf.test.ts", { header: "// @module-tag git\r\n" });
  // Vitest ignores the case when it matches the argument test/crlf.test.ts.
  addTest(pkg, "test/CRLF.test.tsx");
  addTest(pkg, "test/other.test.ts", { header: "// @module-tag github\n" });
  addTest(addPackage("@usine/server"), "test/second.test.ts", tag);
  // The test script of the package excludes its only tagged file.
  addTest(addPackage("excluded"), "test/integration/live.test.ts", tag);
  // To import a file of this package, Vitest needs a browser, which the job doesn't have.
  addTest(addPackage("@usine/web"), "test/tool.browser.test.tsx", {
    header: 'const tool = "git";\n',
  });

  const result = run("./git-tests.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = ["block.spec", "crlf.test", "probe.test", "second.test"];
  assert.deepEqual(
    events(),
    ["import", "run"].flatMap((event) => files.map((file) => `${event} test/${file}.ts`)),
  );
  const [build, ...others] = builds();
  assert.deepEqual(others, []);
  // The test task of @usine/server also needs the package's own build, which --only skips.
  for (const filter of ["example^...", "@usine/server...", "excluded^..."])
    assert.ok(build.split(" ").includes(`--filter=${filter}`), build);
  assert.doesNotMatch(build, / -- /u, "arguments after -- change the hash of the builds");
});

test("git-oldest runs a test tagged git in a file without the module tag, and no untagged test", (t) => {
  const { pkg, addTest, run, events } = gitFixture(t);
  addTest(pkg, "test/tagged.test.ts", {
    header: 'const tags = ["timing", "git"];\n',
    options: "{ tags },",
  });
  addTest(pkg, "test/untagged.test.ts", { header: 'const tool = "git";\n' });
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(
    events().filter((event) => event.startsWith("run")),
    ["run test/tagged.test.ts"],
  );
});

test("a failed git test fails the job after the other packages have run", (t) => {
  const { pkg, addPackage, addTest, run, events } = gitFixture(t);
  const header = "// @module-tag git\n";
  addTest(pkg, "test/fails.test.ts", { header, body: 'throw new Error("broken");' });
  addTest(addPackage("second"), "test/second.test.ts", { header });
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(events().includes("run test/second.test.ts"), result.stdout);
});

test("git-oldest fails when no file mentions the git tag", (t) => {
  const { pkg, addTest, run } = gitFixture(t);
  addTest(pkg, "test/untagged.test.ts");
  const result = run("./git-tests.mjs");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No test file mentions the tag git/u);
});

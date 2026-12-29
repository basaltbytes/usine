import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { timingFixture } from "./timing-fixture.mjs";
import { missingGitTag, missingTimingTag } from "./test-tags.mjs";

test("the tag check rejects spawn with git until the file has the git tag", (t) => {
  const { pkg, git, run } = timingFixture(t);
  const path = join(pkg, "test/clone.test.ts");
  const source = `// @module-tag timing
import { spawn } from "node:child_process";
spawn("git", ["clone", url]);`;
  writeFileSync(path, source);
  git("add", path);
  const missing = run("./test-tags.mjs");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /clone\.test\.ts needs \/\/ @module-tag git/u);
  writeFileSync(path, `// @module-tag git\n${source}`);
  const tagged = run("./test-tags.mjs");
  assert.equal(tagged.status, 0, tagged.stderr);
});

test("the git tag applies to command names, including the first argument in an array", () => {
  for (const command of [
    'Command.make("git", "status")',
    "ChildProcess.make('git', args)",
    'spawnSync("git", args)',
    'execFile(\n  "git", args, callback)',
    'execFileSync("git")',
    'run("git", args)',
    'output("git", args)',
    'const argv = ["git", ...args]',
  ]) {
    assert.ok(missingGitTag(command), command);
    assert.ok(!missingGitTag(`// @module-tag git\n${command}`), command);
  }
  assert.ok(!missingGitTag('spawn("echo", ["the tool", "git"])'));
  assert.ok(!missingGitTag('// spawn("git", args)'));
  assert.ok(!missingGitTag('command === "git"'));
});

test("the tag check rejects the git tag on one test, which git-oldest doesn't find", (t) => {
  const { pkg, run } = timingFixture(t);
  const path = join(pkg, "test/clone.spec.ts");
  for (const tags of ['["git"]', '["timing", "git"]', '"git"']) {
    writeFileSync(path, `it("clones", { tags: ${tags} }, clone);`);
    const single = run("./test-tags.mjs");
    assert.equal(single.status, 1, tags);
    assert.match(single.stderr, /clone\.spec\.ts needs \/\/ @module-tag git/u);
  }
  writeFileSync(path, '// @module-tag git\nit("clones", { tags: ["timing"] }, clone);');
  const tagged = run("./test-tags.mjs");
  assert.equal(tagged.status, 0, tagged.stderr);
});

test("the tag check reads an untracked test and skips a deleted one", (t) => {
  const { pkg, git, run } = timingFixture(t);
  const path = join(pkg, "test/child.test.ts");
  const source = 'import { spawn } from "node:child_process";';
  writeFileSync(path, source);
  const missing = run("./test-tags.mjs");
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes("packages/example/test/child.test.ts"), missing.stderr);
  writeFileSync(path, `// @module-tag timing\n${source}`);
  const tagged = run("./test-tags.mjs");
  assert.equal(tagged.status, 0, tagged.stderr);
  git("add", path);
  rmSync(path);
  const deleted = run("./test-tags.mjs");
  assert.equal(deleted.status, 0, deleted.stderr);
});

test("the tag check follows local test helpers through cycles and stops at src", (t) => {
  const { pkg, git, run } = timingFixture(t);
  const testFile = join(pkg, "test/child.test.ts");
  const source = 'import { spawn } from "./support";';
  writeFileSync(testFile, source);
  writeFileSync(join(pkg, "test/support.ts"), 'export { spawn } from "./process.ts";');
  writeFileSync(
    join(pkg, "test/process.ts"),
    'import "./support.ts"; export { spawn } from "node:child_process";',
  );
  mkdirSync(join(pkg, "src"));
  writeFileSync(join(pkg, "src/server.ts"), 'import "node:http";');
  writeFileSync(join(pkg, "test/unit.test.ts"), 'import "../src/server.ts";');
  git("add", "packages/example/test", "packages/example/src");
  const missing = run("./test-tags.mjs");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /child\.test\.ts/u);
  writeFileSync(testFile, `// @module-tag timing\n${source}`);
  const tagged = run("./test-tags.mjs");
  assert.equal(tagged.status, 0, tagged.stderr);
});

test("a stub spawner in a helper exempts only its Effect process import", (t) => {
  const { pkg, git, run } = timingFixture(t);
  const helper = join(pkg, "test/fake.ts");
  const source = 'import { ChildProcessSpawner } from "effect/process";';
  writeFileSync(join(pkg, "test/user.test.ts"), 'import "./fake.ts";');
  writeFileSync(helper, source);
  git("add", "packages/example/test");
  assert.equal(run("./test-tags.mjs").status, 1);
  writeFileSync(helper, `// @stub-spawner\n${source}`);
  const exempt = run("./test-tags.mjs");
  assert.equal(exempt.status, 0, exempt.stderr);
  writeFileSync(helper, `// @stub-spawner\n${source}\nimport "node:net";`);
  assert.equal(run("./test-tags.mjs").status, 1);
});

test("a process test needs a timing tag on the file or a test", () => {
  const file = "child.test.ts";
  const source = 'import { spawn } from "node:child_process";';
  assert.ok(missingTimingTag(file, `${source}\n// it("runs", { tags: ["timing"] }, run);`));
  assert.ok(missingTimingTag(file, 'import { ChildProcess } from "effect/process";'));
  assert.ok(
    missingTimingTag(file, 'import { NodeChildProcessSpawner } from "@effect/platform-node";'),
  );
  assert.ok(missingTimingTag(file, 'const child = require( "child_process" );'));
  assert.ok(missingTimingTag(file, `// @module-tag timming\n${source}`));
  assert.ok(!missingTimingTag(file, `// @module-tag timing\n${source}`));
  assert.ok(!missingTimingTag(file, `${source}\nit("runs", { tags: ["timing"] }, run);`));
});

test("browser files, network imports, Playwright and NodeHttpServer require timing", () => {
  assert.ok(missingTimingTag("ui.browser.test.tsx", ""));
  for (const name of [
    "node:net",
    "node:http",
    "node:https",
    "node:http2",
    "net",
    "http",
    "https",
    "http2",
    "playwright",
  ]) {
    assert.ok(missingTimingTag("server.test.mts", `await import('${name}')`));
  }
  assert.ok(missingTimingTag("server.test.ts", "NodeHttpServer.layerTest"));
  assert.ok(!missingTimingTag("unit.test.ts", 'import { join } from "node:path"'));
});

test("Vitest rejects an undeclared tag in a workspace package", (t) => {
  const cwd = fileURLToPath(new URL("../../packages/core/", import.meta.url));
  const folder = mkdtempSync(join(cwd, "strict-tags-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "misspelled.test.ts");
  writeFileSync(file, 'import { it } from "vitest"; it("typo", { tags: ["timming"] }, () => {});');
  const result = spawnSync("node_modules/.bin/vitest", ["run", file], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tag "timming" is not defined/u);
});

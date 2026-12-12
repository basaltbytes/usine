import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { legPackages } from "./flake-gate.mjs";
import { vitestPackages } from "./test-tags.mjs";

test("the three legs partition the Vitest packages", () => {
  const names = (packages) => packages.map(({ manifest }) => manifest.name).sort();
  assert.deepEqual(names(legPackages("web")), ["@usine/web"]);
  assert.deepEqual(names(legPackages("server")), ["@usine/server"]);
  assert.deepEqual(names(["web", "server", "node"].flatMap(legPackages)), names(vitestPackages()));
});

test("the gate stops on the first failure and names run 3 and the failing test", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "flake-gate-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = join(cwd, "packages/example");
  for (const dir of ["apps", "tooling", "packages/example"])
    mkdirSync(join(cwd, dir), { recursive: true });
  symlinkSync(
    new URL("../../packages/core/node_modules", import.meta.url),
    join(pkg, "node_modules"),
  );
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "example", scripts: { test: "vitest run" } }),
  );
  writeFileSync(
    join(pkg, "vitest.config.mjs"),
    'export default { test: { tags: [{ name: "timing" }] } };',
  );
  writeFileSync(join(pkg, "unchanged.test.mjs"), 'throw new Error("unchanged file ran")');
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
    });
  git("init", "--quiet");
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
  git("add", "packages/example/changed.test.mjs");
  git("commit", "-qm", "add test");
  // Only the dependency build is a stub. Run the fixture with the installed Vitest.
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$1" = turbo ]; then echo "$@" > build; exit 0; fi
shift
exec "node_modules/.bin/$@"
`,
    { mode: 0o755 },
  );
  const run = (leg) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./flake-gate.mjs", import.meta.url)), leg],
      { cwd, encoding: "utf8", env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` } },
    );
  assert.equal(run("web").status, 0);
  const result = run("node");
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 1, log);
  assert.match(log, /run 3/iu);
  assert.match(log, /fails on the third attempt/u);
  assert.match(readFileSync(join(cwd, "build"), "utf8"), /--filter=example\^\.\.\./u);
  assert.equal(readFileSync(join(pkg, "count"), "utf8"), "xxx");
});

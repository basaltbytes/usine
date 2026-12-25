import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, "scripts/type-check.mjs");

test("every package type-checks through scripts/type-check.mjs", () => {
  const packages = JSON.parse(
    execFileSync("pnpm", ["list", "--recursive", "--depth=-1", "--json"], {
      cwd: root,
      encoding: "utf8",
    }),
  );
  const checked = [];
  for (const { name, path } of packages) {
    const { scripts = {} } = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    if (path !== root.slice(0, -1) && scripts.check !== undefined) checked.push(name);
    for (const [key, command] of Object.entries(scripts)) {
      // Builds emit with `tsc -b`, and the root `prepare` patches the compiler.
      if (key === "build" || key === "prepare") continue;
      assert.doesNotMatch(
        command,
        /\b(?:tsc|tsgo)\b|--checkers\b/u,
        `${name}: run the type check in "${key}" with node ../../scripts/type-check.mjs`,
      );
    }
  }
  assert.ok(checked.length > 0, "pnpm lists the packages that have a check script");
});

test("a type error fails the type check", (t) => {
  // Under node_modules, so that the compiler resolves the repository's TypeScript.
  mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
  const cwd = mkdtempSync(join(root, "node_modules/.cache/type-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const check = (source) => {
    writeFileSync(join(cwd, "main.ts"), source);
    return spawnSync(process.execPath, [script, "--noEmit", "main.ts"], { cwd, encoding: "utf8" });
  };
  const failed = check('export const count: number = "one";\n');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /TS2322/u);
  const passed = check("export const count: number = 1;\n");
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
});

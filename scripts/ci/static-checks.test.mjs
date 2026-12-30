import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";
import { staticChecks } from "./static-checks.mjs";

test("the static checks report every failure and fail when any check fails", (t) => {
  const { write, run } = repository(t, "static-checks");
  for (const name of staticChecks) write(`scripts/ci/${name}.mjs`);
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);

  const failing = [staticChecks[0], staticChecks[2]];
  for (const name of failing) {
    write(`scripts/ci/${name}.mjs`, `console.error("${name} finding"); process.exitCode = 1;`);
  }
  const failed = run();
  assert.equal(failed.status, 1);
  for (const name of failing) {
    assert.ok(failed.stderr.includes(`${name} finding\n${name} failed (exit 1)\n`), failed.stderr);
  }
  assert.ok(failed.stdout.includes(`${staticChecks.at(-1)} passed\n`), failed.stdout);
});

test("the static checks reject a switch in every view outside the shared components", (t) => {
  const { write, run } = repository(t, "static-checks");
  for (const name of staticChecks) write(`scripts/ci/${name}.mjs`);
  const controls = new URL("./rune-controls.mjs", import.meta.url);
  write("scripts/ci/rune-controls.mjs", `import ${JSON.stringify(controls)};`);
  const views = ["apps/rune/src/ui/app_settings.rs", "apps/rune/src/ui/components.rs"];
  for (const view of views) write(view, `el().role("switch");`);
  const result = run();
  assert.equal(result.status, 1);
  for (const view of views) {
    assert.ok(result.stderr.includes(`${view}:1 builds its own switch.`), result.stderr);
  }
});

test("the static checks refuse a dependency range in a package.json", (t) => {
  const { write, run } = repository(t, "static-checks");
  for (const name of staticChecks) write(`scripts/ci/${name}.mjs`);
  const versions = new URL("./exact-versions.mjs", import.meta.url);
  write("scripts/ci/exact-versions.mjs", `import ${JSON.stringify(versions)};`);
  write("scripts/ci/exact-versions.json", "{}");
  write("apps/web/package.json", '{ "devDependencies": { "@babel/core": "^7.29.7" } }');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^apps\/web\/package\.json: Set @babel\/core in devDependencies /mu);
});

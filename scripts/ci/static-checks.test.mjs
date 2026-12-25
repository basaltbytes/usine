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

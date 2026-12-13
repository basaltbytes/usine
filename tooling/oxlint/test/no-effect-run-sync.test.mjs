import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAs } from "./lint.mjs";

const direct = 'import { Effect } from "effect"; Effect.runSync(Effect.void);';

for (const [file, source] of [
  ["packages/x/src/main.ts", direct],
  ["apps/server/src/db/reader.ts", 'import { Effect as E } from "effect"; E["runSync"](task);'],
  ["packages/x/src/job.ts", 'import * as E from "effect/Effect"; E.runSync(task);'],
  ["packages/x/src/call.ts", 'import { runSync as run } from "effect/Effect"; run(task);'],
]) {
  test(`rejects Effect.runSync in ${file}`, () => {
    const result = lintAs(file, source);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /no-effect-run-sync/u);
  });
}

test("allows test code, unrelated methods and other Effect functions", () => {
  const tests = lintAs("packages/x/test/reader.ts", direct);
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);
  const source = lintAs(
    "packages/x/src/reader.ts",
    `
    import { Effect } from "effect";
    Effect.runPromise(task);
    export function run(Effect) { Effect.runSync(task); }
  `,
  );
  assert.equal(source.status, 0, source.stdout + source.stderr);
});

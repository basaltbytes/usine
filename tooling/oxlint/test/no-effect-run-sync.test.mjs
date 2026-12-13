import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAs } from "./lint.mjs";

function rejects(file, source) {
  const result = lintAs(file, source);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /no-effect-run-sync/u);
}

for (const [file, source] of [
  ["apps/server/src/db/reader.ts", 'import { Effect as E } from "effect"; E["runSync"](task);'],
  ["packages/x/src/job.ts", 'import * as E from "effect/Effect"; E.runSync(task);'],
  ["packages/x/src/global.ts", "Effect.runSync(task);"],
]) {
  test(`rejects Effect.runSync in ${file}`, () => rejects(file, source));
}

for (const name of ["runSync", "runSyncExit", "runSyncWith", "runSyncExitWith"]) {
  const call = name.endsWith("With") ? "(context)(task)" : "(task)";
  for (const [kind, source] of [
    ["member", `import { Effect } from "effect"; Effect.${name}${call};`],
    ["named import", `import { ${name} as run } from "effect/Effect"; run${call};`],
  ]) {
    test(`rejects ${name} as a ${kind}`, () => rejects("packages/x/src/call.ts", source));
  }
}

test("allows test code, unrelated methods and other Effect functions", () => {
  const tests = lintAs(
    "packages/x/test/reader.ts",
    'import { Effect } from "effect"; Effect.runSync(Effect.void);',
  );
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);
  const source = lintAs(
    "packages/x/src/reader.ts",
    `
    import { Effect } from "effect";
    import { runSync } from "./worker.ts";
    import * as db from "./db.ts";
    runSync(task);
    db.runSync(task);
    other.runSync(task);
    Effect.runPromise(task);
    export function run(Effect) { Effect.runSync(task); }
  `,
  );
  assert.equal(source.status, 0, source.stdout + source.stderr);
});

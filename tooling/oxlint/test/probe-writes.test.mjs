import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAs } from "./lint.mjs";

test("rejects a file write in a lint test", () => {
  const result = lintAs(
    "tooling/oxlint/test/example.test.mjs",
    'import { writeFileSync } from "node:fs";\nwriteFileSync("example.ts", "");',
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /no-restricted-imports/u);
});

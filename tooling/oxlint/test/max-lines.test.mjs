import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAs } from "./lint.mjs";

for (const [file, limit] of [
  ["packages/x/src/example.ts", 1000],
  ["packages/orchestrator/src/operator/operator.ts", 1648],
]) {
  test(`${file} can have at most ${limit} lines`, () => {
    const source = "export {};\n" + "// line\n".repeat(limit - 1);
    const allowed = lintAs(file, source);
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    const refused = lintAs(file, source + "// extra\n");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /max-lines/u);
  });
}

test("the generated protocol has no line limit", () => {
  const result = lintAs(
    "packages/agents/src/protocol/codex/generated.ts",
    "export {};\n" + "// line\n".repeat(1500),
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

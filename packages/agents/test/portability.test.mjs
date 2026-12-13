// @module-tag timing
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("requires GNU find -printf", () => {
  const paths = execFileSync("find", [".", "-printf", "%p"], {
    cwd: import.meta.dirname,
    encoding: "utf8",
  });
  expect(paths).toContain("./portability.test.mjs");
});

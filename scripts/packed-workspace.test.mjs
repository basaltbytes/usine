import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertLockedVersions } from "./packed-workspace.mjs";

// npm nests a second version of a package in the folder of its dependent, so a check that reads only
// the top of node_modules misses it.
test("a nested package at a version that pnpm-lock.yaml doesn't resolve fails the check", (t) => {
  const project = mkdtempSync(join(tmpdir(), "usine-packed-workspace-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const write = (folder, name, version) => {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, "package.json"), JSON.stringify({ name, version }));
  };
  const drift = join("node_modules", "app", "node_modules", "@probe", "drift");
  write(join("node_modules", "app"), "app", "1.0.0");
  write(drift, "@probe/drift", "0.0.1");

  assert.throws(
    () => assertLockedVersions(project, ["app"]),
    ({ message }) => message.endsWith(`\n  @probe/drift@0.0.1 at ${drift}`),
  );
});

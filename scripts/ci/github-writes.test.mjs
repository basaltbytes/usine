import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./github-writes.mjs", import.meta.url));
const deletion = "HttpClientRequest.delete(`${repo}/git/refs/heads/${ref}`)";
const merge = "HttpClientRequest.put(`${repo}/pulls/${pull.number}/merge`)";

test("only the guarded GitHub module can merge pull requests or delete branches", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "github-writes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (path, source) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  const check = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });

  write("packages/github/src/merge.ts", `${merge}\n${deletion}`);
  write("packages/github/test/merge.test.ts", deletion);
  write("packages/api/src/operator.ts", '"/api/projects/:owner/:repository/pulls/:item/merge"');
  const allowed = check();
  assert.equal(allowed.status, 0, allowed.stderr);

  write("packages/other/src/nested/merge.ts", deletion);
  write("apps/server/src/action.ts", merge);
  const refused = check();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /packages\/other\/src\/nested\/merge\.ts/u);
  assert.match(refused.stderr, /apps\/server\/src\/action\.ts/u);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

test("files that share a prefix belong in a folder named after it", (t) => {
  const { write, baseline, run } = repository(t, "name-prefixes");
  baseline({});
  write("packages/x/src/loop/a.ts");
  write("packages/x/src/loop/b.ts");
  write("packages/x/test/loop-a.ts");
  write("packages/x/test/loop-b.ts");
  write("packages/x/src/loop-a.ts");
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);

  write("packages/x/src/loop-b.ts");
  write("apps/server/src/nested/item.ts");
  write("apps/server/src/nested/item-history.ts");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /packages\/x\/src\/loop\//u);
  assert.match(refused.stderr, /apps\/server\/src\/nested\/item\//u);
});

test("an exception covers only the listed files in that folder", (t) => {
  const { write, baseline, run } = repository(t, "name-prefixes");
  baseline({
    "packages/x/src/loop": { files: ["loop-a.ts", "loop-b.ts"], reason: "predates the check" },
  });
  write("packages/x/src/loop-a.ts");
  write("packages/x/src/loop-b.ts");
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
  write("packages/x/src/loop-c.ts");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /loop-c.ts/u);
});

test("a missing or blank exception reason reports the shared prefix", (t) => {
  const { write, baseline, run } = repository(t, "name-prefixes");
  const files = ["loop-a.ts", "loop-b.ts"];
  for (const file of files) write(`packages/x/src/${file}`);
  for (const entry of [{ files }, { files, reason: "  " }]) {
    baseline({ "packages/x/src/loop": entry });
    const refused = run();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Move .* into packages\/x\/src\/loop\//u);
  }
});

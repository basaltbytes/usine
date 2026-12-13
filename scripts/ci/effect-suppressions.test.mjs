import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const path = "packages/x/src/example.ts";
const existing = "// @effect-diagnostics nodeBuiltinImport:off\n";
const directive = "// @effect-diagnostics-next-line cryptoRandomUUIDInEffect:off";

function checkout(t) {
  const { git, write, baseline, run } = repository(t, "effect-suppressions");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  function commit(source) {
    if (source !== undefined) write(path, source);
    git("add", ".");
    git("commit", "-qm", "change");
  }
  baseline({ nodeBuiltinImport: 1 });
  commit(existing);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { commit, write, baseline, run };
}

test("only added suppressions require a nonempty reason, even when counts match", (t) => {
  const { commit, baseline, run } = checkout(t);
  const original = run();
  assert.equal(original.status, 0, original.stderr);
  baseline({ nodeBuiltinImport: 1, cryptoRandomUUIDInEffect: 1 });
  for (const suffix of ["", " --  "]) {
    commit(existing + directive + suffix);
    const refused = run();
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(path));
    assert.match(refused.stderr, /-- <reason>/u);
  }
  commit(existing + directive + " -- The host supplies the UUID.");
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("a later unrelated commit cannot hide a suppression without a reason", (t) => {
  const { commit, write, baseline, run } = checkout(t);
  baseline({ nodeBuiltinImport: 1, cryptoRandomUUIDInEffect: 1 });
  commit(existing + directive);
  write("README.md", "Unrelated change");
  commit();
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /-- <reason>/u);
});

test("adding and removing suppressions requires updating each count", (t) => {
  const { commit, write, baseline, run } = checkout(t);
  commit(directive + " -- The host supplies the UUID.");
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nodeBuiltinImport has 0/u);
  assert.match(result.stderr, /cryptoRandomUUIDInEffect has 1/u);

  write("apps/web/src/page.tsx", "// @effect-diagnostics schemaSync:off -- Synchronous callback.");
  write("tooling/test/test.mts", "// @effect-diagnostics schemaSync:error");
  baseline({ cryptoRandomUUIDInEffect: 1, schemaSync: 1 });
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
});

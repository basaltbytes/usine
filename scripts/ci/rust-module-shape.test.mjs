import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

test("the third prefixed module fails and reports where to move the family", (t) => {
  const { write, run } = repository(t, "rust-module-shape");
  write("apps/rune/src/ui/scenes_full.rs");
  write("apps/rune/src/ui/scenes_detail.rs");
  write("apps/rune/src/ui/scene_view.rs");
  assert.equal(run().status, 0);
  write("apps/rune/src/ui/scenes_desktop.rs");
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    "apps/rune/src/ui has scenes_desktop.rs, scenes_detail.rs, scenes_full.rs; move them into apps/rune/src/ui/scenes/ and drop the prefix.\n",
  );
});

test("a folder module with the prefix lowers the threshold to two siblings", (t) => {
  const { write, run } = repository(t, "rust-module-shape");
  write("src/run/mod.rs");
  write("src/run_parts/mod.rs");
  write("src/run/detail.rs");
  assert.equal(run().status, 0);
  write("src/run_task_detail.rs");
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src has run_parts\/mod.rs, run_task_detail.rs/u);
});

test("a directory can have 60 production modules across both file layouts", (t) => {
  const { write, run } = repository(t, "rust-module-shape");
  for (let i = 1; i <= 60; i++) write(`src/item${i}.rs`);
  assert.equal(run().status, 0);
  write("src/extra/mod.rs");
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "src has 61 non-test modules; the limit is 60.\n");
});

test("only package-level Cargo target directories skip prefix grouping", (t) => {
  const { write, run } = repository(t, "rust-module-shape");
  write("apps/rune/Cargo.toml");
  function writeFamily(dir) {
    write(`apps/rune/${dir}/cli_apply_update.rs`);
    write(`apps/rune/${dir}/cli_list_scenes.rs`);
    write(`apps/rune/${dir}/cli_smoke.rs`);
  }
  for (const dir of ["tests", "benches", "examples"]) writeFamily(dir);
  assert.equal(run().status, 0);
  writeFamily("src/examples");
  assert.match(run().stderr, /apps\/rune\/src\/examples has cli_apply_update.rs/u);
});

test("cfg(test) modules and descendants count toward neither limit", (t) => {
  const { write, run } = repository(t, "rust-module-shape");
  write("src/lib.rs", '#[cfg(test)]\n#[path = "run_tests.rs"]\nmod tests;');
  write("src/run_tests.rs", "mod item_a;\nmod item_b;\nmod item_c;");
  for (const name of ["a", "b", "c"]) write(`src/run_tests/item_${name}.rs`);
  write("src/run.rs");
  write("src/run_detail.rs");
  for (let i = 1; i <= 57; i++) write(`src/item${i}.rs`);
  assert.equal(run().status, 0);
});

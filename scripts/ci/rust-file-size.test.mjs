import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const atLimit = "// comment\n\n".repeat(400);
const oversized = atLimit + "fn extra() {}";

test("800 lines pass and the next line fails even without a trailing newline", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("src/lib.rs", atLimit);
  assert.equal(run().status, 0);
  write("src/lib.rs", oversized);
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    "src/lib.rs has 801 non-test lines; the limit is 800. Move part of it into another module.\n",
  );
});

test("inline test modules end at the closing brace in column zero", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  const source = `${atLimit}#[cfg(test)]
mod tests {
    fn check() {
    }
}
#[cfg(test)]
#[allow(dead_code)]
mod other_tests {
}
`;
  write("main.rs", source);
  assert.equal(run().status, 0);
  write("main.rs", source + "fn after() {}\n");
  assert.match(run().stderr, /main.rs has 801 non-test lines/u);
});

test("test modules include declared descendants in both Rust directory layouts", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("src/lib.rs", "#[cfg(test)]\n#[allow(dead_code)]\nmod cases;");
  write("src/cases.rs", atLimit + "mod fixtures;");
  write("src/cases/fixtures/mod.rs", atLimit + "pub(crate) mod data;");
  write("src/cases/fixtures/data.rs", oversized);
  assert.equal(run().status, 0);
  write("src/cases/other.rs", oversized);
  assert.match(run().stderr, /other\.rs has 801/u);
});

test("a path attribute replaces the default lookup relative to the declaring file", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("src/model.rs", '#[cfg(test)]\n#[path = "fixtures.rs"]\nmod tests;');
  write("src/fixtures.rs", oversized);
  write("src/model/tests.rs", oversized);
  const result = run();
  assert.match(result.stderr, /model\/tests\.rs has 801/u);
  assert.doesNotMatch(result.stderr, /fixtures/u);
});

test("test-like names and unrelated cfg attributes do not exempt production files", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("main.rs", "#[cfg(test)]\nfn helper() {}\nmod foo_tests;\nmod tests;");
  write("foo_tests.rs", oversized);
  write("tests.rs", oversized);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^foo_tests\.rs has 801/mu);
  assert.match(result.stderr, /^tests\.rs has 801/mu);
});

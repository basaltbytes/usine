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

test("only cfg(test) skips inline modules through the closing brace in column zero", (t) => {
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
  write("main.rs", `mod helpers {\n${atLimit}}\n`);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /main\.rs has 802 non-test lines/u);
});

test("main.rs and lib.rs exempt test modules and their descendants in both layouts", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("src/main.rs", "#[cfg(test)]\nmod checks;");
  write("src/checks.rs", oversized);
  write("src/lib.rs", "#[cfg(test)]\n#[allow(dead_code)]\nmod cases;");
  write("src/cases.rs", atLimit + "mod fixtures;");
  write("src/cases/fixtures/mod.rs", atLimit + "pub(crate) mod data;");
  write("src/cases/fixtures/data.rs", oversized);
  assert.equal(run().status, 0);
  write("src/cases/other.rs", oversized);
  assert.match(run().stderr, /other\.rs has 801/u);
});

test("a path relative to the declaring file overrides only the next module", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write(
    "src/model.rs",
    `#[cfg(test)]
#[path = "fixtures.rs"]
mod tests;
#[cfg(test)]
mod cases;`,
  );
  write("src/fixtures.rs", oversized);
  write("src/model/tests.rs", oversized);
  write("src/model/cases.rs", oversized);
  const result = run();
  assert.match(result.stderr, /model\/tests\.rs has 801/u);
  assert.doesNotMatch(result.stderr, /fixtures|cases/u);
});

test("test-like names and unrelated cfg attributes do not exempt production files", (t) => {
  const { write, run } = repository(t, "rust-file-size");
  write("main.rs", "#[cfg(test)]\nfn helper() {}\nmod foo_tests;\n#[cfg(not(test))]\nmod tests;");
  write("foo_tests.rs", oversized);
  write("tests.rs", oversized);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^foo_tests\.rs has 801/mu);
  assert.match(result.stderr, /^tests\.rs has 801/mu);
});

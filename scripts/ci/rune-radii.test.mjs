import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const view = "apps/rune/src/ui/task_detail/diff.rs";

test("reports direct radii and literals after nested calls in multiline corners", (t) => {
  const { write, run } = repository(t, "rune-radii");
  write(
    view,
    `el().radius(5.0)
    .corners([
        0.0, 0.0, // top
        inset(theme.kit.radius.lg), 11.0,
    ]);`,
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `${view}:1 uses radius 5.0. Use a theme radius token.
${view}:2 uses radius 11.0. Use a theme radius token.
`,
  );
});

test("quote characters, raw strings and continued strings cannot hide a radius in Rust code", (t) => {
  const { write, run } = repository(t, "rune-radii");
  write(
    view,
    String.raw`fn render<'a>(out: &'a mut String) {
    out.push('"');
    let e = el().radius(5.0);
    out.push('"');
    let label = r##"quote "# and .radius(7.0)"##;
    e.radius(6.0);
    let hint = "Allow the agent to push \
        and wait for CI";
    e.radius(9.0).child(text("Files"));
}`,
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /diff\.rs:3 uses radius 5\.0/u);
  assert.match(result.stderr, /diff\.rs:6 uses radius 6\.0/u);
  assert.match(result.stderr, /diff\.rs:9 uses radius 9\.0/u);
  assert.doesNotMatch(result.stderr, /radius 7\.0/u);
});

test("allows theme tokens, square corners and pills and ignores comments and strings", (t) => {
  const { write, run } = repository(t, "rune-radii");
  write(
    view,
    String.raw`// el().radius(4.0)
/* .corners([3.0, 3.0, 3.0, 3.0]) */
let example = "\".radius(8.0)\"";
el().radius(theme.kit.radius.md).corners([0.0, 0.0, 999.0, 999.0]);`,
  );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

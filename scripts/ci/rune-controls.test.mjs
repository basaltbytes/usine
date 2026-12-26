import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const view = "apps/rune/src/ui/settings/instance/general.rs";

test("rejects a view that builds its own switch or tabs", (t) => {
  const { write, run } = repository(t, "rune-controls");
  write(
    view,
    `let track = el().role("switch");
row()
    .role(
        "tablist",
    )
    .child(el().role("tab"));`,
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `${view}:1 builds its own switch. Use Switch from ui::components.
${view}:3 builds its own tablist. Use page_tabs from ui::components.
${view}:6 builds its own tab. Use page_tab from ui::components.
`,
  );
});

test("names the shared component of each role", (t) => {
  const { write, run } = repository(t, "rune-controls");
  write(
    view,
    `el().role("radiogroup");
el().role("radio");
el().role("checkbox");
el().role("menu");
el().role("menuitem");
el().role("menuitemcheckbox");
el().role("menuitemradio");
el().role("option");
el().role("progressbar");`,
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `${view}:1 builds its own radiogroup. Use SegmentedControl from ui::components.
${view}:2 builds its own radio. Use SegmentedControl from ui::components.
${view}:3 builds its own checkbox. Use Checkbox from ui::components.
${view}:4 builds its own menu. Use Menu from rune_kit.
${view}:5 builds its own menuitem. Use Menu from rune_kit.
${view}:6 builds its own menuitemcheckbox. Use Menu from rune_kit.
${view}:7 builds its own menuitemradio. Use Menu from rune_kit.
${view}:8 builds its own option. Use OptionList from ui::components.
${view}:9 builds its own progressbar. Use ProgressBar or usine_mark_running_el from ui::components.
`,
  );
});

test("a continued string, a raw literal or an escaped character cannot hide a role", (t) => {
  const { write, run } = repository(t, "rune-controls");
  write(
    view,
    String.raw`let hint = "Allow the agent to push \
            and wait for CI";
el().role("switch");
el().role(r#"tablist"#);
let marks = ['\u{2713}','"'];
el().role(r"tab");
let quotes = ['\x27','"'];
el().role("switch");`,
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `${view}:3 builds its own switch. Use Switch from ui::components.
${view}:4 builds its own tablist. Use page_tabs from ui::components.
${view}:6 builds its own tab. Use page_tab from ui::components.
${view}:8 builds its own switch. Use Switch from ui::components.
`,
  );
});

test("accepts these roles in the shared components", (t) => {
  const { write, run } = repository(t, "rune-controls");
  write("apps/rune/src/ui/components/switch.rs", `el().role("switch");`);
  write("apps/rune/src/ui/components/tabs.rs", `row().role("tablist").child(el().role("tab"));`);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test("accepts other roles, comments, strings and reads of a role", (t) => {
  const { write, run } = repository(t, "rune-controls");
  write(
    view,
    String.raw`// el().role("switch")
/* old /* icon */ el().role("tab"); */
let example = r#"el().role("switch")"#;
let escaped = "el().role(\"tab\")";
el().role("group");
assert!(elements.iter().any(|e| e.role == "switch"));`,
  );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

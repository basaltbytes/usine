//! The nodes that hold a lot: tables, and long texts.

use std::collections::BTreeMap;
use std::time::Duration;

use super::nodes::drawn;
use super::times::wakes;
use super::*;
use crate::ui::tests_design::{line_pixels, text_colors};

pub(super) fn named(rt: &Runtime<AppState>, key: &str) -> ElementInfo {
    let mut inside = inside(rt, "builds.a").into_iter();
    let found = inside.find(|e| e.key.as_deref() == Some(key));
    found.unwrap_or_else(|| panic!("no {key}"))
}

pub(super) fn showing(rt: &Runtime<AppState>, text: &str) -> ElementInfo {
    let mut inside = inside(rt, "builds.a").into_iter();
    let found = inside.find(|e| e.text.as_deref() == Some(text));
    found.unwrap_or_else(|| panic!("no {text} in {:?}", texts(rt, "builds.a")))
}

pub(super) fn middle([x, y, w, h]: [f32; 4]) -> (f32, f32) {
    (x + w / 2.0, y + h / 2.0)
}

pub(super) fn click(rt: &mut Runtime<AppState>, (x, y): (f32, f32)) {
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    frame(rt);
}

/// Catches a press that runs twice or for another row, a row without `onPress` that looks like a
/// button, and a hover that runs the script or shows nothing.
#[test]
fn a_press_on_a_row_of_a_table_runs_once_and_a_hover_runs_nothing() {
    let slots = r#"const pressed = [];
const row = (name) => ({ cells: [name, ui.pill("Ready")], onPress: () => { pressed.push(name); } });
export default definePlugin({ slots: { overview: { a: () => ui.col([
  ui.text(`Pressed: ${pressed.join(" ")}`),
  ui.table({
    key: "table",
    columns: [{ title: "Name" }, { title: "State", w: 96 }],
    rows: [row("one"), { cells: ["still"] }, row("three")],
  }),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let fill = |rt: &Runtime<AppState>, key: &str| {
        let row = named(rt, key);
        let inside = format!("{}/", row.path);
        let mut elements = rt.elements().into_iter();
        let line = elements.find(|e| e.path.starts_with(&inside));
        line.expect("the content of the row").effective_fill
    };
    let [first, still] = ["plugin-table-row-0", "plugin-table-row-1"];
    let at_rest = [first, still].map(|key| fill(&rt, key));
    let before = calls(&rt, "builds");
    let [x, y, w, h] = named(&rt, "table").rect;
    for step in 0..40 {
        rt.pointer_move(x + w / 2.0, y + h * step as f32 / 40.0);
        rt.frame(FRAME);
    }
    for (key, at_rest, is_button) in [(first, at_rest[0], true), (still, at_rest[1], false)] {
        let (x, y) = middle(named(&rt, key).rect);
        rt.pointer_move(x, y);
        wait(&mut rt, 1.0);
        assert_eq!(fill(&rt, key) != at_rest, is_button, "{key}");
    }
    assert_eq!(calls(&rt, "builds"), before);

    for (name, pressed) in [
        ("three", "Pressed: three"),
        ("still", "Pressed: three"),
        ("one", "Pressed: three one"),
    ] {
        let at = middle(showing(&rt, name).rect);
        click(&mut rt, at);
        assert_eq!(texts(&rt, "builds.a")[1], pressed, "{name}");
    }
}

/// Catches a table whose rows stay as they were until the user does something in the plugin.
#[test]
fn new_data_reaches_the_rows_of_a_table() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => ui.table({
  columns: [{ title: "Run" }],
  rows: (data.overview()?.recentRuns ?? []).map((run) => ({ cells: [run.id] })),
}) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    for (count, expected) in [
        (3, &["run-0", "run-1", "run-2"][..]),
        (1, &["run-0"]),
        (2, &["run-0", "run-1"]),
    ] {
        let desk = desk(&rt, count);
        apply(&mut rt, BackendEvent::DeskLoaded(desk));
        assert_eq!(texts(&rt, "builds.a")[2..], *expected);
    }
}

/// Catches a cell that goes to the column of its neighbor, because the one before it is empty or has
/// several nodes, and a cell that ignores the width or the alignment of its column.
#[test]
fn each_cell_of_a_table_is_in_its_column() {
    let (rt, problem) = drawn(
        r#"ui.table({
  columns: [{ title: "Name", grow: 1 }, { title: "Of two", w: 120 }, { title: "Count", w: 80, align: "end" }],
  rows: [
    { cells: ["full", ui.text("state"), 12] },
    { cells: [null, [ui.text("left"), ui.text("right")], 7] },
    { cells: ["short"] },
  ],
})"#,
    );
    assert_eq!(problem, None);
    let left = |text: &str| showing(&rt, text).rect[0];
    let right = |text: &str| left(text) + showing(&rt, text).rect[2];
    assert_eq!(left("full"), left("Name"));
    assert_eq!(left("short"), left("Name"));
    for text in ["state", "left"] {
        assert_eq!(left(text), left("Of two"), "{text}");
    }
    for text in ["12", "7"] {
        assert!((right(text) - right("Count")).abs() < 1.0, "{text}");
    }
    assert_eq!(left("Count") - left("Of two"), 120.0 + 12.0);
}

/// Catches columns that share the room equally whatever their `grow`, a cell beside the middle of a
/// centered column, and a long text that takes the room of the next cell or more lines.
#[test]
fn a_table_shares_its_room_as_its_columns_say() {
    let long = "a-name-that-is-longer-than-its-column ".repeat(8);
    let (rt, problem) = drawn(&format!(
        r#"ui.table({{
  columns: [{{ title: "One", grow: 1 }}, {{ title: "Three", grow: 3 }}, {{ title: "Middle", w: 160, align: "center" }}],
  rows: [{{ cells: [{}, "short", "m"] }}],
}})"#,
        json!(long)
    ));
    assert_eq!(problem, None);
    let rect = |text: &str| showing(&rt, text).rect;
    let [one, three] = ["One", "Three"].map(|title| rect(title)[2]);
    assert!((three - 3.0 * one).abs() < 1.0, "{one} and {three}");
    assert!((middle(rect("m")).0 - middle(rect("Middle")).0).abs() < 1.0);
    let cut = showing(&rt, &long);
    let [x, _, w, h] = cut.rect;
    assert!(x + w <= rect("One")[0] + one + 0.5, "{:?}", cut.rect);
    assert_eq!(h, rect("short")[3]);
    let [drawn, _] = cut.text_size.expect("the size of the text");
    assert!(drawn <= w + 0.5, "{drawn} in {w}");
}

/// Catches a mistake in a table that shows a wrong table or words about the app's own code, and a
/// long table that nothing explains.
#[test]
fn a_mistake_in_a_table_is_named() {
    for (given, expected) in [
        ("{}", "ui.table needs a list of columns"),
        (
            "{ columns: [], rows: [] }",
            "ui.table needs a list of columns",
        ),
        (
            "{ columns: [{ title: 'A' }] }",
            "ui.table needs a list of rows",
        ),
        (
            "{ columns: [{}], rows: [] }",
            "ui.table needs a title for each column",
        ),
        (
            "{ columns: [{ title: 'A' }], rows: [{}] }",
            "A row of ui.table needs a list of cells",
        ),
        (
            "{ columns: [{ title: 'A' }], rows: [{ cells: [1, 2] }] }",
            "A row of ui.table has more cells than columns: 2 for 1",
        ),
        (
            "{ columns: [{ title: 'A', align: 'left' }], rows: [] }",
            "ui.table: align of the column \"A\" must be start, center, or end",
        ),
    ] {
        let (_, problem) = drawn(&format!("ui.table({given})"));
        assert_eq!(problem, Some(format!("init.js:3: {expected}")), "{given}");
    }
    for (name, most) in [("w", 10_000), ("grow", 1_000)] {
        for value in ["0", &(most + 1).to_string(), "0 / 0", "1 / 0", "'12'"] {
            let given = format!("{{ columns: [{{ title: 'A', {name}: {value} }}], rows: [] }}");
            let (_, problem) = drawn(&format!("ui.table({given})"));
            let expected = format!(
                "init.js:3: ui.table: {name} of the column \"A\" must be a number from 1 to {most}"
            );
            assert_eq!(problem, Some(expected), "{given}");
        }
        let (_, problem) = drawn(&format!(
            "ui.table({{ columns: [{{ title: 'A', {name}: {most} }}], rows: [] }})"
        ));
        assert_eq!(problem, None, "{name}: {most}");
    }

    for (length, expected) in [
        (200, &[][..]),
        (
            201,
            &["ui.table in Card a has more than 200 children. Use ui.virtualList."],
        ),
    ] {
        let (rt, _) = drawn(&format!(
            "ui.table({{ columns: [{{ title: 'A' }}], rows: Array.from({{ length: {length} }}, () => ({{ cells: [1] }})) }})"
        ));
        assert_eq!(log(&rt, "builds"), expected);
    }
}

/// Catches HTML that the app leaves out or draws, and a link that a screen reader takes for text or
/// that opens nothing.
#[test]
fn markdown_shows_html_as_text_and_opens_its_links() {
    let (mut rt, problem) = drawn(
        r##"ui.markdown("# Report\n\nA <b>bold</b> word.\n\n<div>A block</div>\n\n[Docs](https://docs.usine.dev)")"##,
    );
    assert_eq!(problem, None);
    // The engine puts marks that nobody sees around words with a slash, to keep their order.
    let shown = texts(&rt, "builds.a").into_iter();
    let shown: Vec<_> = shown
        .map(|text| text.replace(['\u{2066}', '\u{2069}'], ""))
        .collect();
    for text in [
        "Report",
        "A <b>bold</b> word.",
        "<div>A block</div>",
        "Docs",
    ] {
        assert!(shown.iter().any(|on| on == text), "{text} in {shown:?}");
    }
    fn links(node: &rune::rune_json::Value, found: &mut Vec<String>) {
        if node["role"] == "link" {
            found.push(node["name"].as_str().unwrap_or_default().to_owned());
        }
        for child in node["children"].as_array().into_iter().flatten() {
            links(child, found);
        }
    }
    let mut found = Vec::new();
    links(&rt.accessibility_json(), &mut found);
    assert!(found.iter().any(|name| name == "Docs"), "{found:?}");
    let [x, y, _, h] = showing(&rt, "Docs").rect;
    click(&mut rt, (x + 4.0, y + h / 2.0));
    assert_eq!(rt.take_url_requests(), ["https://docs.usine.dev"]);
}

/// Catches a diff that throws for a text that is none, and one that loses lines.
#[test]
fn a_diff_shows_every_file_and_a_plain_text_as_code() {
    for text in ["No changes", "", "- one\n+ two"] {
        let (rt, problem) = drawn(&format!("ui.diff({})", json!(text)));
        assert_eq!(problem, None, "{text}");
        let code = inside(&rt, "builds.a").into_iter();
        let code: Vec<_> = code.filter(|e| e.role == "code").collect();
        assert_eq!(code.len(), 1, "{text}");
        assert!(texts(&rt, "builds.a").iter().any(|on| on == text), "{text}");
    }

    let patch = "diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1 +1 @@
-let old = 1;
+let new = 1;
\\ No newline at end of file
diff --git a/old.rs b/old.rs
--- a/old.rs
+++ /dev/null
@@ -1 +0,0 @@
-let gone = 1;";
    let (rt, problem) = drawn(&format!("ui.diff({})", json!(patch)));
    assert_eq!(problem, None);
    let shown = texts(&rt, "builds.a");
    for line in patch.lines() {
        assert!(shown.iter().any(|on| on == line), "{line} in {shown:?}");
    }
}

/// Catches a long text that reaches the app whole, one that loses an end that fits because an emoji
/// counts twice, one that is a single character too long, a cut that nothing explains, and one that
/// fills the log.
#[test]
fn a_text_over_the_limit_is_cut_and_the_log_says_so_once() {
    for node in ["text", "markdown", "code", "diff"] {
        let words = format!(
            "ui.{node} \"long\" in Card a has more than 200,000 characters. The rest doesn't show."
        );
        for (end, rest, logged) in [
            ("😀Z", "", vec![]),
            ("😀Z", "c", vec![words.clone()]),
            // Here, no character counts twice.
            ("bZ", "c", vec![words]),
        ] {
            // Without `rest`, these are 200,000 characters.
            let slots = format!(
                r#"let count = 0;
const long = "a ".repeat(99_999) + "{end}{rest}";
export default definePlugin({{ slots: {{ overview: {{ a: () => ui.col([
  ui.button(`Draw ${{count}}`, {{ key: "draw", onPress: () => {{ count += 1; }} }}),
  ui.{node}(long, {{ key: "long", maxH: 80 }}),
]) }} }} }});"#
            );
            let (mut rt, _sent) = mount(vec![draws(&["a"], &slots)], &[]);
            for _ in 0..3 {
                rt.click("draw");
                frame(&mut rt);
            }
            let shown = texts(&rt, "builds.a");
            assert!(shown.iter().any(|text| text == "Draw 3"), "{node}");
            let long = shown.iter().max_by_key(|text| text.len()).expect("a text");
            assert_eq!(
                (long.chars().count(), long.ends_with(&format!(" {end}"))),
                (200_000, true),
                "{node} {end}{rest}"
            );
            assert_eq!(log(&rt, "builds"), logged);
        }
    }
}

/// Catches code without the colors of its language, a patch that takes the language of its first
/// file for all, a deleted file without colors, and a renamed file with the language of its old name.
#[test]
fn code_and_each_file_of_a_diff_have_the_colors_of_their_language() {
    let patch = "diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1 +1 @@
-let old = 1;
+let new = 1;
diff --git a/old.rs b/old.rs
--- a/old.rs
+++ /dev/null
@@ -1 +0,0 @@
-let gone = 1;
diff --git a/old.txt b/new.rs
--- a/old.txt
+++ b/new.rs
@@ -1 +1 @@
-let old = 2;
+let new = 2;";
    for (node, lines) in [
        (
            "ui.code('let a = 1;', { language: 'rust' })".to_owned(),
            &[("let a = 1;", true)][..],
        ),
        ("ui.code('let a = 1;')".to_owned(), &[("let a = 1;", false)]),
        (
            format!("ui.diff({})", json!(patch)),
            &[
                ("-let old = 1;", false),
                ("+let new = 1;", false),
                ("-let gone = 1;", true),
                ("+let new = 2;", true),
            ],
        ),
    ] {
        let (mut rt, problem) = drawn(&node);
        assert_eq!(problem, None, "{node}");
        for (line, is_colored) in lines {
            let colors = text_colors(&line_pixels(&mut rt, "plugin-card-builds.a", line));
            assert_eq!(
                colors.len() > 1,
                *is_colored,
                "{line} of {node}: {colors:?}"
            );
        }
    }
}

/// Catches a diff that builds each of its lines, which would stop the script.
#[test]
fn a_long_diff_builds_only_the_lines_on_screen() {
    let (rt, problem) = drawn(
        r#"ui.diff("--- a/a.rs\n+++ b/a.rs\n@@ -0,0 +1,9000 @@\n" + "+let a = 1;\n".repeat(9000))"#,
    );
    assert_eq!(problem, None);
    let lines = texts(&rt, "builds.a").into_iter();
    let built = lines.filter(|text| text == "+let a = 1;").count();
    assert!((10..200).contains(&built), "{built}");
    let engine = &rt.state.desktop_plugins.get("builds").expect("the script");
    let used = engine.running().expect("it runs").engine.time_used();
    assert!(used < Duration::from_secs(1), "{used:?}");
}

/// Catches a node that is higher than the script says, and one whose end nobody can reach.
#[test]
fn a_node_with_a_height_scrolls() {
    let table = "ui.table({ key: 'node', maxH: 100, columns: [{ title: 'A' }], rows: Array.from({ length: 50 }, (_, at) => ({ cells: [`Line ${at}`] })) })";
    let lines = "Array.from({ length: 200 }, (_, at) => `Line ${at}`)";
    for (node, height) in [
        (table.to_owned(), 100.0),
        (
            format!("ui.markdown({lines}.join('\\n\\n'), {{ key: 'node', h: 120 }})"),
            120.0,
        ),
        (
            format!("ui.code({lines}.join('\\n'), {{ key: 'node', h: 120 }})"),
            120.0,
        ),
        (
            format!("ui.code({lines}.join('\\n'), {{ key: 'node' }})"),
            384.0,
        ),
        (
            format!("ui.diff('@@ -0,0 +1,200 @@\\n+' + {lines}.join('\\n+'), {{ key: 'node' }})"),
            384.0,
        ),
        (
            format!("ui.code({lines}.join('\\n'), {{ key: 'node', h: 500 }})"),
            500.0,
        ),
        (
            format!(
                "ui.diff('@@ -0,0 +1,200 @@\\n+' + {lines}.join('\\n+'), {{ key: 'node', maxH: 500 }})"
            ),
            500.0,
        ),
    ] {
        let (mut rt, problem) = drawn(&format!("ui.col([{node}])"));
        assert_eq!(problem, None, "{node}");
        let [x, y, w, h] = named(&rt, "node").rect;
        assert_eq!(h, height, "{node}");
        let tops = |rt: &Runtime<AppState>| {
            let inside = inside(rt, "builds.a").into_iter();
            let lines = inside.filter(|e| {
                let text = e.text.as_deref().unwrap_or_default();
                text.trim_start_matches('+').starts_with("Line ")
            });
            lines.map(|e| (e.text, e.rect[1])).collect::<Vec<_>>()
        };
        let before = tops(&rt);
        turn_wheel_over(&mut rt, [x, y, w, h.min(90.0)]);
        assert_ne!(tops(&rt), before, "{node}");
        assert_eq!(named(&rt, "node").rect[1], y, "the page scrolled: {node}");
    }
}

/// Catches a node that nobody sees beside the others, one that fails there, and a clock that wakes
/// the window of a scene, whose time is fixed.
#[test]
fn the_scene_of_the_nodes_shows_each_one() {
    // What each node shows, or what is in it.
    let samples = BTreeMap::from([
        ("row", "Staging"),
        ("col", "Labels"),
        ("box", "Box"),
        ("text", "Text"),
        ("rich", "Text with a bold part"),
        ("each", "Initial Catppuccin Mocha desktop tokens"),
        ("virtualList", "Row 1 of a virtual list"),
        ("icon", "Branch"),
        ("pill", "acme/core"),
        ("status", "Running"),
        ("heading", "Controls"),
        ("callout", "The build server didn't answer."),
        ("empty", "No builds"),
        ("button", "Button"),
        ("iconButton", "Refresh"),
        ("link", "Link"),
        ("table", "eu-hetzner-1"),
        ("markdown", "cargo nextest run"),
        ("code", "    worker.capacity.saturating_sub(used)"),
        ("diff", "-        text.to_owned()"),
        ("meter", "2 of 6 slots"),
        ("sparkline", "Runs for each hour"),
        ("bars", "Tokens for each hour"),
        ("elapsed", "42s"),
        ("relativeTime", "5m ago"),
        ("switch", "Only failed"),
    ]);
    let (mut rt, _sent) = mount_scene("plugin-nodes", (1360.0, 860.0), |_| {});
    frame(&mut rt);
    assert_eq!(problem(&rt, "gallery"), None);
    assert_eq!(log(&rt, "gallery"), Vec::<String>::new());
    let mut on_page = rt.elements();
    on_page.retain(|e| e.path.contains("/plugin-page-content/"));
    let rect = |text: &str| {
        let mut elements = on_page.iter();
        let found = elements.find(|e| e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("no {text}")).rect
    };
    let shown = on_page.iter().flat_map(|e| [&e.text, &e.label]).flatten();
    let shown: Vec<&String> = shown.collect();
    let meters = on_page.iter().filter(|e| e.role == "meter");
    let meters: Vec<&String> = meters.filter_map(|e| e.label.as_ref()).collect();
    let mut modules = contract::MODULES.iter();
    let ui = modules.find(|module| module.name == "@usine/desktop/ui");
    for node in ui.expect("the ui module").functions {
        // It shows nothing of its own. Without it, only the gap of the row is between the two texts.
        if *node == "spacer" {
            let [left, _, width, _] = rect("Text");
            let between = rect("Text with a bold part")[0] - (left + width);
            assert!(between > 100.0, "{node}: {between}");
            continue;
        }
        let sample = samples.get(node);
        let sample = sample.unwrap_or_else(|| panic!("no sample of {node}"));
        // The text beside the meter says the same.
        let shown = if *node == "meter" { &meters } else { &shown };
        let is_shown = shown
            .iter()
            .any(|text| text.lines().any(|line| line == *sample));
        assert!(is_shown, "{node}: no {sample} in {shown:?}");
    }
    assert_eq!(wakes(&mut rt), [], "the time of a scene stands still");
}

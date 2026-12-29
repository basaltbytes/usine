//! What fits, wraps, and scrolls in the blocks of a walkthrough.

use rune::render::Kind;
use rune::{ElementInfo, Runtime, ScrollBars};
use serde_json::{Value, json};

use crate::state::{AppState, StepOutputCache};
use crate::ui::markdown::plain_markdown_el;
use crate::ui::tests_design::keyed;
use crate::ui::tests_layout::mount_scene;

const DEFAULT: (f32, f32) = (1360.0, 2600.0);
const NARROW: (f32, f32) = (960.0, 2600.0);

fn scene(size: (f32, f32)) -> Runtime<AppState> {
    mount_scene("task-walkthrough", size, |_| {}).0
}

/// A walkthrough at [`NARROW`] with one section of `blocks`, about `files`.
fn page(files: Value, blocks: Value) -> Runtime<AppState> {
    let payload = json!({
        "format": 2, "walkthrough": 1, "title": "Page", "commit": "a91f4c82d1b20e31",
        "headDistance": 0, "lang": "en", "meta": {}, "files": files,
        "nav": [{"kind": "section", "label": "Page", "ref": "page"}],
        "sections": [{"id": "page", "title": "Page", "hash": "s", "blocks": blocks}],
        "errors": [], "sourcePath": "walkthroughs/page.md"
    });
    let show = |state: &mut AppState| {
        let task = state.active_task.as_mut().expect("a task");
        task.walkthrough.active_section = Some("page".to_owned());
        task.outputs_cache.insert(
            ("run-142".to_owned(), "walkthrough".to_owned()),
            StepOutputCache::from_walkthrough_json(payload),
        );
    };
    mount_scene("task-walkthrough", NARROW, show).0
}

fn right(e: &ElementInfo) -> f32 {
    e.rect[0] + e.rect[2]
}

/// The right edge of the text `e`, also when a line is wider than its box.
fn drawn_right(e: &ElementInfo) -> f32 {
    let [width, _] = e.text_size.expect("a text");
    e.rect[0] + e.rect[2].max(width)
}

fn bottom(e: &ElementInfo) -> f32 {
    e.rect[1] + e.rect[3]
}

fn middle(e: &ElementInfo) -> f32 {
    e.rect[1] + e.rect[3] / 2.0
}

/// The texts inside the element `key`.
fn texts_in<'a>(elements: &'a [ElementInfo], key: &str) -> Vec<&'a ElementInfo> {
    let within = format!("{}/", keyed(elements, key).path);
    let texts = elements.iter().filter(|e| e.text.is_some());
    texts.filter(|e| e.path.starts_with(&within)).collect()
}

/// The first text that contains `text` inside the element `key`.
fn text_in<'a>(elements: &'a [ElementInfo], key: &str, text: &str) -> &'a ElementInfo {
    let mut found = texts_in(elements, key).into_iter();
    found
        .find(|e| e.text.as_deref().is_some_and(|t| t.contains(text)))
        .unwrap_or_else(|| panic!("no text {text} in {key}"))
}

/// Checks that no line of the text `e` is wider than its box.
#[track_caller]
fn assert_fits(e: &ElementInfo) {
    let [width, _] = e.text_size.expect("a text");
    assert!(width <= e.rect[2] + 0.5, "{width} in {:?}", e.rect);
}

/// Checks that a cut path still shows its file name to the last letter.
#[track_caller]
fn assert_shows_file_name(rt: &Runtime<AppState>, e: &ElementInfo) {
    let path = e.text.as_deref().expect("a path");
    let name = path.rfind('/').map_or(0, |slash| slash + 1);
    // One letter in from each edge, so that neither point is on the ellipsis.
    let at = |x: f32| rt.text_offset_at(&e.path, x, middle(e)).expect("a byte");
    let shown = [at(e.rect[0] + 10.0), at(right(e) - 10.0)];
    assert!(e.text_cut, "{path} is cut");
    assert!(
        shown[0] <= name && shown[1] + 2 >= path.len(),
        "{path} shows {shown:?}"
    );
}

/// Checks that the badge `status` in the file row `toggle` is on the line of the path `name`.
#[track_caller]
fn assert_beside_status(elements: &[ElementInfo], toggle: &str, status: &str, name: &ElementInfo) {
    let status = text_in(elements, toggle, status);
    let apart = (middle(status) - middle(name)).abs();
    assert!(apart < 2.0, "{status:?} {name:?}");
    assert!(right(status) <= name.rect[0], "{status:?} {name:?}");
}

/// Catches a table that grows to its longest line instead of wrapping it.
#[test]
fn a_table_that_fits_wraps_its_text() {
    let elements = scene(DEFAULT).elements();
    let block = "wt-block-1-3";
    let note = text_in(&elements, block, "Kept intact when live tail responses");
    assert!(right(note) <= right(keyed(&elements, block)), "{note:?}");
    assert!(note.rect[3] > 30.0, "two lines: {note:?}");
}

const HEADS: [&str; 3] = ["Authentication", "Backward compatible", "Rate"];
/// Headings whose no-break spaces keep each of them on one line.
const JOINED_HEADS: [&str; 4] = [
    "Role",
    "Read\u{a0}access",
    "Write\u{a0}access",
    "Merge\u{a0}changes",
];
const LONG_PATH: &str = "packages/orchestrator/src/internal/reconciliation/supervisors.ts";
const LONG_NOTE: &str =
    "settings.authentication.providers.github.appPrivateKeyDescription.helpText";

/// Tables with long words and too many columns, one block for each kind.
fn wide_tables() -> Runtime<AppState> {
    let heads = [HEADS; 4].concat();
    let code = json!({"c": LONG_PATH});
    let cells = vec![[json!([code]), json!([LONG_NOTE])]; 4].concat();
    let translated = |path: &str, lang: &str| {
        json!({"path": path, "status": "M", "lang": lang, "additions": 1, "deletions": 1,
            "entries": {"new": 1, "updated": 1, "removed": 1}, "note": LONG_NOTE})
    };
    page(
        json!([]),
        json!([
            {"b": "matrix", "head": heads,
                "rows": [{"label": "row", "cells": vec![true; 12]}]},
            {"b": "table", "head": [], "rows": [cells]},
            {"b": "i18n", "rows": [translated("i18n/fr.po", "fr"), translated("i18n/en.po", "en")]},
            {"b": "fields", "rows": [{"name": "field", "kind": "u64", "badges": [], "tags": [],
                "note": [code]}]},
            {"b": "table", "head": vec![["Rate"]; 10], "rows": [[["one"]]]},
            {"b": "matrix", "head": JOINED_HEADS,
                "rows": [{"label": "Guest", "cells": [true, false, true]}]},
        ]),
    )
}

/// Catches a heading, also one with a no-break space, or a long word that runs into the next
/// column.
#[test]
fn the_words_of_a_table_stay_in_their_columns() {
    let elements = wide_tables().elements();
    let heads_in = |block, names: &[&str]| {
        let mut heads = texts_in(&elements, block);
        heads.retain(|e| names.contains(&e.text.as_deref().unwrap_or_default()));
        heads
    };
    let heads = heads_in("wt-block-0-0", &HEADS);
    let joined = heads_in("wt-block-0-5", &JOINED_HEADS);
    let cells = texts_in(&elements, "wt-block-0-1");
    assert_eq!((heads.len(), joined.len(), cells.len()), (12, 4, 8));
    for row in [&heads, &joined, &cells] {
        for pair in row.windows(2) {
            assert!(right(pair[0]) <= pair[1].rect[0], "{pair:?}");
        }
    }
    let note = text_in(&elements, "wt-block-0-2", LONG_NOTE);
    let language = text_in(&elements, "wt-block-0-2", "Language");
    assert!(right(note) <= language.rect[0], "{note:?}");
    for text in [&heads, &joined, &cells, &vec![note]].into_iter().flatten() {
        assert_fits(text);
    }
    for text in cells.into_iter().chain([note]) {
        assert!(text.rect[3] > 30.0, "more than one line: {text:?}");
    }
}

/// Catches a table whose last column stays out of reach, also when only its rows or only its
/// headings are that wide.
#[test]
fn a_wide_table_scrolls_to_its_last_column() {
    let mut rt = wide_tables();
    for area in [
        "wt-block-0-0-scroll",
        "wt-block-0-1-scroll",
        "wt-block-0-2-table-scroll",
        "wt-block-0-3-scroll",
        "wt-block-0-4-scroll",
        "wt-block-0-5-scroll",
    ] {
        let end = |rt: &Runtime<AppState>| {
            let elements = rt.elements();
            let texts = texts_in(&elements, area).into_iter();
            texts.map(drawn_right).fold(0.0, f32::max) - right(keyed(&elements, area))
        };
        assert!(end(&rt) > 0.0, "{area} has to scroll");
        scroll_to_end(&mut rt, area);
        assert!(end(&rt) <= 0.0, "{area} ends {} too far", end(&rt));
    }
}

fn scroll_to_end(rt: &mut Runtime<AppState>, area: &str) {
    let at = area.to_owned();
    rt.update(move |_, tx| tx.scroll_to_instant(at, 10_000.0, 0.0));
    rt.frame(1.0 / 60.0);
}

/// Catches a file name that is cut to nothing beside the view switch.
#[test]
fn a_narrow_code_header_keeps_the_file_name_and_the_link() {
    let rt = scene(NARROW);
    let elements = rt.elements();
    let block = "wt-block-1-2";
    let toggle = format!("{block}-toggle");
    assert_shows_file_name(&rt, text_in(&elements, &toggle, "transcript_reducer.rs"));
    assert_fits(text_in(&elements, &toggle, "lines 114"));
    let link = keyed(&elements, &format!("{block}-github"));
    let switch = keyed(&elements, &format!("{block}-view"));
    assert!(right(link) <= right(keyed(&elements, block)), "{link:?}");
    assert!(bottom(link) <= switch.rect[1], "{link:?} {switch:?}");
}

/// Catches the path of a changed file that drops below its status, or that the counts leave no
/// room for.
#[test]
fn a_narrow_file_row_keeps_the_path_beside_its_status() {
    let path = "packages/orchestrator/src/state/transcript_reducer_test.rs";
    let rt = page(
        json!([{"path": path, "status": "A", "additions": 16, "deletions": 0, "hash": "h",
            "lang": "rust"}]),
        json!([{"b": "files", "paths": [path]}]),
    );
    let elements = rt.elements();
    let row = format!("wt-block-0-0:p0:{path}");
    let toggle = format!("{row}-toggle");
    let name = text_in(&elements, &toggle, path);
    assert_shows_file_name(&rt, name);
    assert_beside_status(&elements, &toggle, "A", name);
    let below = bottom(keyed(&elements, &toggle));
    let counts = text_in(&elements, &row, "+16");
    let viewed = keyed(&elements, &format!("{row}-viewed"));
    for e in [counts, viewed] {
        assert!(e.rect[1] >= below, "{e:?} is not below {below}");
    }
}

/// Catches the former path of a renamed file that is cut at the edge of its row, or that moves the
/// status off the line of the current name.
#[test]
fn a_narrow_file_row_shows_the_whole_former_path() {
    for old in [
        "src/state/core/transcript_reducer.rs",
        // A file name that is wider than the row on its own.
        "src/AuthenticationProviderConfigurationIntegrationTests.ts",
    ] {
        let rt = page(
            json!([{"path": "short.rs", "oldPath": old, "status": "R", "additions": 2,
                "deletions": 3, "hash": "h", "lang": "rust"}]),
            json!([{"b": "files", "paths": ["short.rs"]}]),
        );
        let elements = rt.elements();
        let toggle = "wt-block-0-0:p0:short.rs-toggle";
        let former = text_in(&elements, toggle, old);
        assert_fits(former);
        assert_eq!(former.visible, former.rect);
        let name = text_in(&elements, toggle, "short.rs");
        assert_beside_status(&elements, toggle, "R", name);
        assert!(former.rect[1] >= bottom(name), "{former:?} {name:?}");
    }
}

/// Catches a diagram that needs scrolling although it could shrink to the default window.
#[test]
fn the_diagram_of_the_scene_fits_the_default_window() {
    let elements = scene(DEFAULT).elements();
    let area = keyed(&elements, "wt-block-1-1-diagram-scroll");
    let diagram = keyed(&elements, "diagram");
    assert!(diagram.rect[0] >= area.rect[0], "{diagram:?} {area:?}");
    assert!(right(diagram) <= right(area), "{diagram:?} {area:?}");
}

/// Checks that the diagram in `area` starts inside it, and that it scrolls to its end with a bar.
#[track_caller]
fn assert_scrolls_whole_diagram(rt: &mut Runtime<AppState>, area: &str) {
    // The system setting that keeps scroll bars on screen while nothing scrolls.
    rt.set_system_scroll_bars(ScrollBars::Always);
    rt.invalidate();
    rt.settle_all();
    let elements = rt.elements();
    let ends = |elements: &[ElementInfo]| {
        let [area, diagram] = [area, "diagram"].map(|key| keyed(elements, key));
        [diagram.rect[0] - area.rect[0], right(diagram) - right(area)]
    };
    let [start, end] = ends(&elements);
    assert!(start >= 0.0 && end > 0.0, "{start} {end}");
    scroll_to_end(rt, area);
    let elements = rt.elements();
    let [_, end] = ends(&elements);
    assert!(end <= 0.0, "{end}");

    let viewport = keyed(&elements, area);
    let around = viewport.path.rsplit_once('/').expect("a parent").0;
    let mut thumbs = elements
        .iter()
        .filter(|e| e.key.as_deref() == Some("thumb") && e.path.starts_with(around));
    let thumb = thumbs.next().expect("a scroll bar");
    assert!(thumb.opacity > 0.0, "{thumb:?}");
    assert!(thumb.rect[2] > thumb.rect[3], "sideways: {thumb:?}");
    assert_eq!(thumb.visible, thumb.rect);
    assert_eq!(thumb.fill, rt.state.theme.kit.c.border_base);
}

/// Catches a diagram that is cut on both sides of its card, or that scrolls without a bar.
#[test]
fn a_wide_diagram_scrolls_from_its_start_to_its_end() {
    assert_scrolls_whole_diagram(&mut scene(NARROW), "wt-block-1-1-diagram-scroll");
}

/// Catches the same in Markdown, which draws its diagrams through Rune Kit.
#[test]
fn a_wide_diagram_in_markdown_scrolls_from_its_start_to_its_end() {
    const SOURCE: &str = "```mermaid\nsequenceDiagram\n  One->>Two: a\n  Two->>Three: b\n  \
        Three->>Four: c\n  Four->>Five: d\n```\n";
    let mut rt = Runtime::new(
        scene(NARROW).state,
        |s: &AppState, _: &mut rune::Cx<AppState>| {
            plain_markdown_el(SOURCE, "wide", false, false, &s.theme)
        },
        (300.0, 400.0),
        rune::Env::new(true, 1.0),
    );
    rt.frame(0.0);
    rt.settle_all();
    assert_scrolls_whole_diagram(&mut rt, "md-diagram-scroll-0");
}

/// Catches labels of the outline and of diagrams in capitals.
#[test]
fn section_labels_are_shown_as_written() {
    let elements = scene(DEFAULT).elements();
    text_in(&elements, "walkthrough-nav-scroll", "Implementation");
    let (tables, _rx) = mount_scene("walkthrough-tables", DEFAULT, |_| {});
    text_in(&tables.elements(), "wt-block-1-2", "Fields");
}

/// Catches the background of inline code that touches the words around it.
#[test]
fn inline_code_leaves_space_around_its_background() {
    // The edges of glyphs are whole pixels, so a larger scale measures the space between them.
    const SCALE: f32 = 4.0;
    let mut rt = scene(DEFAULT);
    let elements = rt.elements();
    let text = text_in(&elements, "walkthrough-sections-scroll", "?after=<seq>");
    let paint = rt.paint_subtree_at_scale(&text.path, SCALE).expect("paint");
    let mut rects = paint
        .instances
        .iter()
        .filter(|i| i.kind() == Some(Kind::Rect));
    let code = rects.find(|i| i.fill[3] > 0.0).expect("a background").rect;
    let glyphs = paint
        .instances
        .iter()
        .filter(|i| i.kind() == Some(Kind::Glyph));
    let words = glyphs.map(|i| i.rect).filter(|glyph| {
        let y = glyph[1] + glyph[3] / 2.0;
        (code[1]..=code[1] + code[3]).contains(&y)
    });
    let code_end = code[0] + code[2];
    let (mut before, mut after) = (f32::MAX, f32::MAX);
    for [x, _, width, _] in words {
        let center = x + width / 2.0;
        if center < code[0] {
            before = before.min(code[0] - x - width);
        } else if center > code_end {
            after = after.min(x - code_end);
        }
    }
    assert!(before.min(after) >= 3.0 * SCALE, "{before} {after}");
}

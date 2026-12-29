//! What fits, wraps, and scrolls in the blocks of a walkthrough.

use rune::{ElementInfo, Runtime};
use serde_json::json;

use super::build_with_payload;
use crate::state::AppState;
use crate::ui::markdown::plain_markdown_el;
use crate::ui::tests_design::keyed;
use crate::ui::tests_layout::mount_scene;

const DEFAULT: (f32, f32) = (1360.0, 2600.0);
const NARROW: (f32, f32) = (960.0, 2600.0);

fn scene(size: (f32, f32)) -> Runtime<AppState> {
    mount_scene("task-walkthrough", size, |_| {}).0
}

fn right(e: &ElementInfo) -> f32 {
    e.rect[0] + e.rect[2]
}

fn bottom(e: &ElementInfo) -> f32 {
    e.rect[1] + e.rect[3]
}

fn with_text<'a>(elements: &'a [ElementInfo], text: &str) -> &'a ElementInfo {
    let mut found = elements.iter().filter(|e| e.text.as_deref() == Some(text));
    found.next().unwrap_or_else(|| panic!("no text {text}"))
}

/// Catches a table that grows to its longest line instead of wrapping it.
#[test]
fn a_table_that_fits_wraps_its_text() {
    let elements = scene(DEFAULT).elements();
    let table = keyed(&elements, "wt-block-1-3");
    let note = with_text(
        &elements,
        "Kept intact when live tail responses return an empty cursor list.",
    );
    assert!(right(note) <= right(table), "{note:?}");
    assert!(note.rect[3] > 30.0, "two lines: {note:?}");
}

/// Catches a narrow column whose heading or long word runs into the next column.
#[test]
fn the_words_of_a_table_stay_in_their_columns() {
    let heads = ["Authentication", "Backward compatible", "Rate"];
    let path = "packages/orchestrator/src/internal/reconciliation/supervisors.ts";
    let twelve = [heads; 4].concat();
    let code = json!({"c": path});
    let blocks = json!([
        {"b": "matrix", "head": twelve,
            "rows": [{"label": "row", "cells": vec![true; 12]}]},
        {"b": "table", "head": vec![["Head"]; 8], "rows": [vec![[&code]; 8]]},
    ]);
    let (rt, _rx) = build_with_payload(
        json!({
            "format": 2, "walkthrough": 1, "title": "Words", "commit": "a91f4c82d1b20e31",
            "headDistance": 0, "lang": "en", "meta": {}, "files": [],
            "nav": [{"kind": "section", "label": "Words", "ref": "words"}],
            "sections": [{"id": "words", "title": "Words", "hash": "s", "blocks": blocks}],
            "errors": [], "sourcePath": "walkthroughs/words.md"
        }),
        true,
    );
    let elements = rt.elements();
    let starting = |text: &str| -> Vec<&ElementInfo> {
        let found = elements.iter();
        found
            .filter(|e| e.text.as_ref().is_some_and(|t| t.contains(text)))
            .collect()
    };
    let mut titles: Vec<_> = heads.iter().flat_map(|head| starting(head)).collect();
    titles.sort_by(|a, b| a.rect[0].total_cmp(&b.rect[0]));
    let paths = starting(path);
    assert_eq!((titles.len(), paths.len()), (12, 8));
    for row in [titles, paths] {
        for pair in row.windows(2) {
            assert!(right(pair[0]) <= pair[1].rect[0], "{pair:?}");
        }
    }
}

/// Catches the switch that covers the link to GitHub, and a file name cut to nothing.
#[test]
fn a_narrow_code_header_keeps_the_file_name_and_the_link() {
    let elements = scene(NARROW).elements();
    let block = "wt-block-1-2";
    let file = with_text(&elements, "src/state/transcript_reducer.rs");
    let link = keyed(&elements, &format!("{block}-github"));
    let switch = keyed(&elements, &format!("{block}-view"));
    assert!(file.rect[2] > 140.0, "{file:?}");
    assert!(right(link) <= right(keyed(&elements, block)), "{link:?}");
    assert!(bottom(link) <= switch.rect[1], "{link:?} {switch:?}");
}

/// Catches the path of a changed file that drops below its status.
#[test]
fn a_narrow_file_row_keeps_the_path_beside_its_status() {
    let elements = scene(NARROW).elements();
    let toggle = keyed(
        &elements,
        "wt-block-2-0:p1:src/state/transcript_reducer_test.rs-toggle",
    );
    let path = with_text(&elements, "src/state/transcript_reducer_test.rs");
    let [status, path] = [toggle, path].map(|e| e.rect[1] + e.rect[3] / 2.0);
    assert!((status - path).abs() < 2.0, "{status} {path}");
    assert!(toggle.rect[3] < 30.0, "one line: {toggle:?}");
}

/// Whether the diagram in `area` starts inside it, and where its end is after a scroll to it.
fn diagram_ends(rt: &mut Runtime<AppState>, area: &str) -> (bool, f32) {
    let start = keyed(&rt.elements(), "diagram").rect[0];
    let at = area.to_owned();
    rt.update(move |_, tx| tx.scroll_to_instant(at, 10_000.0, 0.0));
    rt.frame(1.0 / 60.0);
    let elements = rt.elements();
    let area = keyed(&elements, area);
    let beyond = right(keyed(&elements, "diagram")) - right(area);
    (start >= area.rect[0], beyond)
}

/// Catches a diagram that is cut on both sides of its card.
#[test]
fn a_wide_diagram_scrolls_from_its_start_to_its_end() {
    let (starts, beyond) = diagram_ends(&mut scene(NARROW), "wt-block-1-1-diagram-scroll");
    assert!(starts && beyond <= 0.0, "{starts} {beyond}");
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
    let (starts, beyond) = diagram_ends(&mut rt, "md-diagram-scroll-0");
    assert!(starts && beyond <= 0.0, "{starts} {beyond}");
}

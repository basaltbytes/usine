use super::{SIZES, mount_scene};
use crate::state::{AppState, WalkthroughDiffMode};
use rune::Runtime;
use usine_rune_core::walkthrough::CodeView;

fn assert_highlighted(rt: &mut Runtime<AppState>, panel: &str, code: &str) {
    let line = rt
        .elements()
        .into_iter()
        .find(|el| el.path.contains(panel) && el.text.as_deref() == Some(code))
        .unwrap_or_else(|| panic!("missing {code} in {panel}"));
    let pixels = rt
        .capture_subtree_pixels(&line.path)
        .expect("capture code line");
    // Isolate the text over transparency. Ignore faint antialiased edges and
    // tolerate rounding when converting the remaining pixels to straight alpha.
    let mut colors: Vec<[u8; 3]> = Vec::new();
    for pixel in pixels
        .rgba()
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|p| p[3] >= 128)
    {
        if !colors
            .iter()
            .any(|rgb| rgb.iter().zip(pixel).all(|(a, b)| a.abs_diff(*b) <= 8))
        {
            colors.push([pixel[0], pixel[1], pixel[2]]);
        }
    }
    assert!(colors.len() >= 3, "{panel} {code}: {colors:?}");
}

#[test]
fn walkthrough_excerpt_and_expanded_diff_show_syntax_colors() {
    let code = "pub fn merge_tail(&mut self, incoming: Vec<Event>) {";
    for view in [CodeView::Plain, CodeView::Change, CodeView::Diff] {
        let (mut rt, _rx) = mount_scene("task-walkthrough", (1440.0, 3600.0), |state| {
            let wt = &mut state.active_task.as_mut().expect("task").walkthrough;
            wt.code_views.insert("wt-block-1-2".into(), view);
            if view == CodeView::Diff {
                wt.file_diff_modes.insert(
                    "wt-block-2-0:p0:src/state/transcript_reducer.rs".into(),
                    WalkthroughDiffMode::Split,
                );
            }
        });
        if view == CodeView::Diff {
            assert_highlighted(&mut rt, "-diff-rows", code);
            assert_highlighted(&mut rt, "-split-l-", "    self.events = incoming;");
            assert_highlighted(&mut rt, "-split-r-", "    self.events.extend(incoming);");
        } else {
            assert_highlighted(&mut rt, "-lines", code);
            assert_highlighted(&mut rt, "-unified", code);
        }
    }
}

#[test]
fn transcript_edit_shows_rust_syntax_colors() {
    let (mut rt, _rx) = mount_scene("run-tools", (1440.0, 2200.0), |_| {});
    assert_highlighted(&mut rt, "tool-diff-", "+self.events.extend(incoming);");
}

#[test]
fn history_shows_json_syntax_colors() {
    let (mut rt, _rx) = mount_scene("history", SIZES[0], |_| {});
    assert_highlighted(&mut rt, "history-diff-", r#"+   "effort": "high","#);
}

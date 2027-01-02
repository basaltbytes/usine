use super::{SIZES, mount_scene};
use crate::state::{AppState, WalkthroughDiffMode};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::settings::history::test_support::{
    agent_file, loop_file, project, refused_agent, refused_loop, show_change, with_long_condition,
};
use rune::color::srgb_encode;
use rune::{Color, Pixels, Runtime};
use rune_kit::syntax::Syntax;
use serde_json::{Value, json};
use usine_rune_core::api::types::ConfigurationEntityKey;
use usine_rune_core::commands::ConfigurationWriteError;
use usine_rune_core::walkthrough::CodeView;

/// The pixels of the line `code` in an element whose path has `panel`.
pub(crate) fn line_pixels(rt: &mut Runtime<AppState>, panel: &str, code: &str) -> Pixels {
    let line = rt
        .elements()
        .into_iter()
        .find(|el| el.path.contains(panel) && el.text.as_deref() == Some(code))
        .unwrap_or_else(|| panic!("missing {code} in {panel}"));
    rt.capture_subtree_pixels(&line.path)
        .expect("capture code line")
}

/// The colors of a text, without what is behind it.
pub(crate) fn text_colors(pixels: &Pixels) -> Vec<[u8; 3]> {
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
    colors
}

fn assert_highlighted(rt: &mut Runtime<AppState>, panel: &str, code: &str) {
    let colors = text_colors(&line_pixels(rt, panel, code));
    assert!(colors.len() >= 3, "{panel} {code}: {colors:?}");
}

/// `color` as a captured pixel has it.
pub(crate) fn pixel_of(color: Color) -> [u8; 4] {
    let [r, g, b] = [color.r, color.g, color.b].map(srgb_encode);
    [r, g, b, color.a].map(|c| (c * 255.0).round() as u8)
}

fn assert_token_color(pixels: &Pixels, code: &str, token: &str, color: Color) {
    // All samples are single-line, monospaced ASCII. Check only the token's columns.
    let width = pixels.size().0 as usize;
    let start = code.find(token).expect("token in line");
    let columns = start * width / code.len()..(start + token.len()) * width / code.len();
    let expected = pixel_of(color);
    let matches = pixels
        .rgba()
        .as_chunks::<4>()
        .0
        .chunks_exact(width)
        .any(|row| {
            row[columns.clone()]
                .iter()
                .any(|pixel| pixel.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 8))
        });
    assert!(
        matches,
        "missing {expected:?} on {token} in {code}, colors {:?}",
        text_colors(pixels)
    );
}

fn assert_changed_lines(rt: &mut Runtime<AppState>, left: &str, right: &str) {
    let colors = &rt.state.theme.colors;
    // Rune maps Rust's `self` (variable.special) to the number color.
    let self_color = colors.needs_you;
    for (panel, code, changed, bg) in [
        (left, "    self.events = incoming;", "=", colors.run_failed),
        (
            right,
            "    self.events.extend(incoming);",
            "extend",
            colors.run_succeeded,
        ),
    ] {
        let pixels = line_pixels(rt, panel, code);
        assert_token_color(&pixels, code, "self", self_color);
        assert_token_color(&pixels, code, changed, bg.alpha(0.26));
    }
}

#[test]
fn walkthrough_keeps_syntax_and_changed_word_backgrounds_in_both_layouts() {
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
            assert_changed_lines(&mut rt, "-split-l-", "-split-r-");
        } else {
            assert_highlighted(&mut rt, "-lines", code);
            assert_highlighted(&mut rt, "-unified", code);
            if view == CodeView::Plain {
                assert_changed_lines(&mut rt, "-unified", "-unified");
            }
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
    let (mut rt, _rx) = mount_scene("history", SIZES[0], |state| {
        let revision = state.history_ui.details.get_mut(&18).expect("revision");
        revision.changes[0].before_text = None;
        revision.changes[0].after_text = None;
    });
    let syntax = syntax_theme(&rt.state.theme);
    // The hunk starts after the opening brace, without which keys look like strings.
    for (code, key, value) in [
        (r#"    "name": "coding-agent","#, "name", "coding-agent"),
        (r#"-   "effort": "medium","#, "effort", "medium"),
        (r#"+   "effort": "high","#, "effort", "high"),
    ] {
        let pixels = line_pixels(&mut rt, "history-diff-", code);
        assert_token_color(&pixels, code, key, syntax.color(Syntax::Property));
        assert_token_color(&pixels, code, value, syntax.color(Syntax::String));
    }
}

/// Catches the text of a file that takes the colors of JSON or none, or of the language of the other
/// side: an agent's Markdown with its frontmatter, YAML, an agent and a loop that today's rules
/// refuse, which the server writes as YAML, and a deleted agent. The long loop catches the same past
/// the part of a text that Rune colors, where each line takes the colors of its hunk.
#[test]
fn history_shows_the_syntax_colors_of_the_file() {
    let checks = "## Checks\n\nRun the tests.\n";
    for (kind, identifier, sides, tokens) in [
        (
            "agent",
            "coding-agent",
            ["medium", "high"].map(|effort| Some(agent_file(effort, checks))),
            vec![
                ("+ effort: high", "effort", Syntax::Property),
                ("  ## Checks", "Checks", Syntax::Heading),
            ],
        ),
        (
            "project",
            "core",
            ["Core", "Factory"].map(|name| Some(project(name))),
            vec![("+ name: Factory", "name", Syntax::Property)],
        ),
        (
            "agent",
            "coding-agent",
            ["gpt-6.1-sol", "gpt-6.2-sol"].map(|model| Some(refused_agent(model))),
            vec![("+ model: gpt-6.2-sol", "model", Syntax::Property)],
        ),
        (
            "loop",
            "core/nightly",
            [
                Some(refused_loop("## Sweep\n")),
                Some(loop_file("## Sweep\n")),
            ],
            vec![
                ("- name: core/nightly", "name", Syntax::Property),
                ("+ ## Sweep", "Sweep", Syntax::Heading),
            ],
        ),
        (
            "loop",
            "core/nightly",
            [
                Some(with_long_condition(refused_loop("## Sweep\n"))),
                Some(with_long_condition(loop_file("## Sweep\n"))),
            ],
            vec![
                ("- outcomeLabels:", "outcomeLabels", Syntax::Property),
                ("+ ## Sweep", "Sweep", Syntax::Heading),
            ],
        ),
        (
            "agent",
            "coding-agent",
            [Some(agent_file("high", checks)), None],
            vec![
                ("- effort: high", "effort", Syntax::Property),
                ("- ## Checks", "Checks", Syntax::Heading),
            ],
        ),
    ] {
        let key = ConfigurationEntityKey::new(kind, identifier);
        let (mut rt, _rx) =
            mount_scene("history", SIZES[0], |state| show_change(state, &key, sides));
        let syntax = syntax_theme(&rt.state.theme);
        for (code, token, kind) in tokens {
            let pixels = line_pixels(&mut rt, "history-diff-", code);
            assert_token_color(&pixels, code, token, syntax.color(kind));
        }
    }
}

#[test]
fn completed_file_change_uses_each_path_despite_the_kind_in_the_title() {
    let (mut rt, _rx) = mount_scene("run-tools", (1440.0, 2200.0), |state| {
        let run = state.active_run.as_mut().expect("run");
        let detail = run.detail.as_mut().expect("detail");
        for entry in &mut detail.transcript {
            if entry.payload["event"]["callId"] != "call-edit" {
                continue;
            }
            let event = &mut entry.payload["event"];
            event["tool"] = json!("file_change");
            if event["_tag"] == "ToolStarted" {
                event["input"] = json!({"type": "fileChange", "id": "call-edit", "changes": []});
            } else {
                event["output"] = json!({
                    "type": "fileChange",
                    "id": "call-edit",
                    "status": "completed",
                    "changes": [
                        {"path": "notes.txt", "kind": {"type": "add"}, "diff": "@@ -0,0 +1 @@\n+let x = 1;"},
                        {"path": "src/state.rs", "kind": {"type": "update"}, "diff": "@@ -1 +1 @@\n-let x = 0;\n+let x = 42;"}
                    ]
                });
            }
        }
    });
    assert_highlighted(&mut rt, "tool-diff-", "+let x = 42;");
    let plain = line_pixels(&mut rt, "tool-diff-", "+let x = 1;");
    assert_eq!(text_colors(&plain).len(), 1);
}

fn mount_history_change(before: Value, after: Value) -> Runtime<AppState> {
    let (rt, _rx) = mount_scene("history", SIZES[0], |state| {
        let revision = state.history_ui.details.get_mut(&18).expect("revision");
        let change = &mut revision.changes[0];
        change.before = Some(before);
        change.after = Some(after);
        change.before_text = None;
        change.after_text = None;
    });
    rt
}

/// Catches a line that takes the colors of another line: one of the other text, or the one at its
/// place in the other text. Each such line has a number or nothing where these have a string.
#[test]
fn history_colors_each_line_from_its_own_text() {
    let mut rt = mount_history_change(
        json!({"persona": "coding-agent", "turns": 40, "limit": 5, "effort": "medium"}),
        json!({"budget": 9, "model": "fast", "persona": "coding-agent", "turns": 40, "limit": 5}),
    );
    let string = syntax_theme(&rt.state.theme).color(Syntax::String);
    for (code, value) in [
        (r#"-   "effort": "medium""#, "medium"),
        (r#"+   "model": "fast","#, "fast"),
        (r#"    "persona": "coding-agent","#, "coding-agent"),
    ] {
        let pixels = line_pixels(&mut rt, "history-diff-", code);
        assert_token_color(&pixels, code, value, string);
    }
}

/// Catches a line that has no colors because Rune doesn't color it in full. In a long text, Rune
/// stops at a number of bytes or of colored ranges, which can be in the middle of a line. Also
/// catches a key before that point that takes the color of a string, as in a hunk on its own.
#[test]
fn history_colors_changes_on_both_sides_of_the_limits_of_rune() {
    let name = "acme/a-repository-with-a-long-name";
    let bytes = |last: &str| Value::from_iter([vec![name; 3_500], vec!["nearby", last]].concat());
    let ranges =
        |last: &str| Value::from_iter([vec![json!(1); 20_000], vec![json!(last)]].concat());
    // The last range that Rune colors is just before the value of `effort`.
    let cut_line = |effort: &str| json!({"values": vec![1; 10_920], "effort": effort});
    // The last byte that Rune colors is between `effort` and the last repository.
    let both_sides = |effort: &str, last: &str| {
        json!({
            "prefix": vec![name; 3_112],
            "a": 1,
            "b": 2,
            "c": 3,
            "d": 4,
            "effort": effort,
            "repositories": ([vec!["next-repository"; 20], vec![last]].concat()),
        })
    };
    for (before, after, tokens) in [
        (
            bytes("acme/old"),
            bytes("acme/new"),
            vec![
                (r#"    "nearby","#, "nearby", Syntax::String),
                (r#"-   "acme/old""#, "acme/old", Syntax::String),
                (r#"+   "acme/new""#, "acme/new", Syntax::String),
            ],
        ),
        (
            ranges("acme/old"),
            ranges("acme/new"),
            vec![
                (r#"-   "acme/old""#, "acme/old", Syntax::String),
                (r#"+   "acme/new""#, "acme/new", Syntax::String),
            ],
        ),
        (
            cut_line("medium"),
            cut_line("high"),
            vec![
                (r#"-   "effort": "medium""#, "medium", Syntax::String),
                (r#"+   "effort": "high""#, "high", Syntax::String),
            ],
        ),
        (
            both_sides("medium", "acme/old"),
            both_sides("high", "acme/new"),
            vec![
                (r#"-   "effort": "medium","#, "effort", Syntax::Property),
                (r#"+   "effort": "high","#, "effort", Syntax::Property),
                (r#"-     "acme/old""#, "acme/old", Syntax::String),
                (r#"+     "acme/new""#, "acme/new", Syntax::String),
            ],
        ),
    ] {
        let mut rt = mount_history_change(before, after);
        let syntax = syntax_theme(&rt.state.theme);
        for (code, token, kind) in tokens {
            let pixels = line_pixels(&mut rt, "history-diff-", code);
            assert_token_color(&pixels, code, token, syntax.color(kind));
        }
    }
}

#[test]
fn history_leaves_json_looking_strings_plain() {
    let mut rt = mount_history_change(json!(r#"{"port": 22}"#), json!(r#"{"port": 2222}"#));
    let pixels = line_pixels(&mut rt, "history-diff-", r#"+ {"port": 2222}"#);
    assert_eq!(text_colors(&pixels).len(), 1);
}

/// The long text also catches a hunk that takes the colors of the hunk before it, which opens a
/// block of code and doesn't show its end.
#[test]
fn conflicts_highlight_worker_yaml_and_agent_markdown() {
    let heading = ("# Coding Agent", "# Updated Agent");
    let prose = "Keep each change small.\n";
    let long_text = [
        &prose.repeat(6_000),
        "```rust\nlet turns = 40;\n",
        &"run();\n".repeat(3),
        "```\n",
        &prose.repeat(3),
        "# Coding Agent\n",
    ]
    .concat();
    for (scene, text, changes, token) in [
        (
            "worker-detail",
            None,
            vec![("port: 22", "port: 2222")],
            "2222",
        ),
        ("agent-detail", None, vec![heading], "Updated"),
        (
            "agent-detail",
            Some(long_text),
            vec![heading, ("turns = 40", "turns = 50")],
            "Updated",
        ),
    ] {
        let (mut rt, _rx) = mount_scene(scene, (1440.0, 2200.0), |state| {
            let editor = &mut state.entity_editor;
            editor.editing = true;
            editor.text_mode = true;
            let entity = editor.entity.as_mut().expect("loaded entity");
            if let Some(text) = text {
                entity.text = text;
            }
            let mut latest = entity.clone();
            editor.write_error = Some(ConfigurationWriteError::StaleRevision {
                expected: latest.number,
                current: latest.number + 1,
                message: "stale".into(),
            });
            latest.number += 1;
            for (original, updated) in &changes {
                latest.text = latest.text.replace(original, updated);
            }
            editor.conflict_latest = Some(latest);
        });
        let code = format!("+ {}", changes[0].1);
        let pixels = line_pixels(&mut rt, "entity-conflict-diff-", &code);
        let colors = &rt.state.theme.colors;
        let expected = if scene == "worker-detail" {
            colors.needs_you
        } else {
            colors.accent
        };
        assert_token_color(&pixels, &code, token, expected);
    }
}

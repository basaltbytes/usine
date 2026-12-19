//! Agent task and Label changes sections for `LoopDrawer`.

use rune::{Color, Cursor, El, ScrollSpec, TextEdit, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, CodeEditor, ControlSize, Markdown, ScrollBar, Select, SelectAppearance,
    SelectOption,
};
use serde_json::Value;
use usine_rune_core::api::types::{ConfigProblem, OperatorView};
use usine_rune_core::flow::{
    FlowLabel, FlowLoop, Moment, MomentRef, ProblemPlace, can_declare_outcomes, moments,
    problem_place,
};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::loops::drawer::triggers::{field_problems, payload_field_picker, problems_list_el};
use crate::ui::loops::nodes::{
    label_token_el, moment_icon, moment_icon_tone, moment_title_and_phrase, stream_icon,
    stream_short_label,
};
use crate::ui::loops::popovers::outcome_form_el;
use crate::ui::loops::state::{
    FlowSceneData, OutcomeFormState, PayloadPickerTarget, edit_loop_field_and_check,
    open_moment_popover,
};

/// Section 2: Agent task (`Agent` Select — plain text only! + `Prompt` Markdown preview / CodeEditor).
pub fn task_section(
    state: &AppState,
    flow: &FlowLoop,
    problems: &[ConfigProblem],
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let roster = state
        .configuration
        .as_ref()
        .map(|c| c.agents.as_slice())
        .unwrap_or(&[]);
    let in_roster = roster.iter().any(|a| a.name == flow.agent);

    let mut options: Vec<SelectOption> = roster
        .iter()
        .map(|a| {
            let detail = format!("{} · {}", a.harness, a.model);
            SelectOption::new(a.name.clone(), format!("{} — {detail}", a.name))
        })
        .collect();
    if !in_roster && !flow.agent.is_empty() {
        options.insert(
            0,
            SelectOption::new(
                flow.agent.clone(),
                format!("{} (not in the roster)", flow.agent),
            ),
        );
    }

    let loop_id_agent = flow.id.clone();
    let agent_probs = field_problems(problems, "agent");
    let agent_select = Select::options("drawer-agent-select", options)
        .appearance(SelectAppearance::Field)
        .fill()
        .match_trigger_width()
        .label("Agent")
        .placeholder("Choose an agent")
        .current(Some(&flow.agent))
        .invalid(!in_roster || !agent_probs.is_empty())
        .open_state(&state.loops_ui.agent_select, |s: &mut AppState| {
            &mut s.loops_ui.agent_select
        })
        .on_choose(move |s: &mut AppState, val, _| {
            edit_loop_field_and_check(
                s,
                &loop_id_agent,
                "agent",
                Some(Value::String(val.to_owned())),
            );
        })
        .build(&theme.kit, overlays);

    let edit_agent_el = (state.shows_view(OperatorView::Configuration)
        && state.is_admin()
        && !flow.agent.trim().is_empty())
    .then(|| {
        let target_agent = flow.agent.clone();
        Button::new("Edit agent")
            .icon(&icons::EXTERNAL_SQUARE)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::AgentDetail {
                    agent: target_agent.clone(),
                });
            })
            .build(&theme.kit)
            .key("drawer-edit-agent-btn")
    });

    let mut agent_block = col()
        .w_full()
        .gap(4.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(
                    text("Agent")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .children(edit_agent_el),
        )
        .child(agent_select);

    if !in_roster && !flow.agent.is_empty() {
        agent_block = agent_block.child(
            row()
                .w_full()
                .gap(4.0)
                .child(icon(&icons::ALERT, 12.0).color(theme.colors.warning))
                .child(
                    text(format!(
                        "{} isn't in the roster, so the loop can't start a run. Choose an agent.",
                        flow.agent
                    ))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.warning)
                    .wrap()
                    .shrink(),
                ),
        );
    }
    if let Some(err) = problems_list_el(&agent_probs, theme) {
        agent_block = agent_block.child(err);
    }

    // Prompt editor / preview
    let prompt_text = &state.loops_ui.prompt_edit.text;
    let line_count = if prompt_text.is_empty() {
        0
    } else {
        prompt_text.lines().count()
    };
    let brace_count = prompt_text.matches("{{").count();
    let counts_text = format!(
        "{line_count} {}, {brace_count} {}",
        if line_count == 1 { "line" } else { "lines" },
        if brace_count == 1 { "field" } else { "fields" },
    );

    let picker_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Prompt);
    let prompt_probs = field_problems(problems, "prompt");

    let prompt_header = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(6.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Prompt")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(
                    text(counts_text)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                ),
        )
        .child(
            row()
                .gap(4.0)
                .center_y()
                .child(
                    Button::new("Fields")
                        .icon(&icons::CODE)
                        .variant(if picker_open {
                            ButtonVariant::Neutral
                        } else {
                            ButtonVariant::GhostMuted
                        })
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if s.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Prompt) {
                                s.loops_ui.payload_picker_open = None;
                            } else {
                                s.loops_ui.prompt_editing = true;
                                s.loops_ui.payload_picker_open = Some(PayloadPickerTarget::Prompt);
                                s.loops_ui.payload_filter_edit = TextEdit::default();
                            }
                        })
                        .build(&theme.kit)
                        .key("drawer-prompt-fields-btn"),
                )
                .child(
                    Button::new("Expand")
                        .icon(&icons::EXPAND)
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            s.loops_ui.writing_sheet_open = !s.loops_ui.writing_sheet_open;
                        })
                        .build(&theme.kit)
                        .key("drawer-prompt-expand-btn"),
                ),
        );

    let loop_id_prompt = flow.id.clone();
    let prompt_body = if state.loops_ui.prompt_editing {
        col()
            .w_full()
            .gap(6.0)
            .child(
                CodeEditor::new(&state.loops_ui.prompt_edit)
                    .language("markdown")
                    .line_numbers(true)
                    .wrap(true)
                    .height(200.0)
                    .scroll_bar_styled(theme.scroll_bar())
                    .invalid(!prompt_probs.is_empty())
                    .on_edit(|s: &mut AppState| &mut s.loops_ui.prompt_edit)
                    .on_change(move |s: &mut AppState, _| {
                        let body = s.loops_ui.prompt_edit.text.clone();
                        edit_loop_field_and_check(
                            s,
                            &loop_id_prompt,
                            "body",
                            Some(Value::String(body)),
                        );
                    })
                    .build(&theme.kit)
                    .key("drawer-prompt-editor"),
            )
            .child(
                row().w_full().justify_end().child(
                    Button::new("Done")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.loops_ui.prompt_editing = false)
                        .build(&theme.kit)
                        .key("drawer-prompt-done-btn"),
                ),
            )
    } else {
        let preview_inner = if prompt_text.trim().is_empty() {
            text("The prompt is empty. Click to write it.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
        } else {
            Markdown::new(prompt_text)
                .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                .scroll_wide(false)
                .build(&theme.kit)
                .key("drawer-prompt-markdown")
        };
        col()
            .key("drawer-prompt-preview")
            .label("Edit loop prompt")
            .w_full()
            .max_h(220.0)
            .padding(8.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_subtle)
            .hover(theme.colors.surface0.alpha(0.6))
            .cursor(Cursor::Pointer)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .on_press(|s: &mut AppState| s.loops_ui.prompt_editing = true)
            .child(preview_inner)
            .scroll_bar_styled(theme.scroll_bar())
    };

    let mut prompt_block = col()
        .w_full()
        .gap(6.0)
        .child(prompt_header)
        .child(prompt_body);
    if picker_open {
        prompt_block = prompt_block.child(payload_field_picker(
            state,
            flow,
            PayloadPickerTarget::Prompt,
            theme,
        ));
    }
    if let Some(err) = problems_list_el(&prompt_probs, theme) {
        prompt_block = prompt_block.child(err);
    }

    col()
        .w_full()
        .gap(12.0)
        .child(agent_block)
        .child(prompt_block)
}

/// Section 3: Label changes (`At start`, `Outcomes`, `CI`, `Stops`).
pub fn labels_section(
    state: &AppState,
    flow: &FlowLoop,
    scene: &FlowSceneData,
    problems: &[ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let expanded_empty = state.loops_ui.labels_section_expanded.contains(&flow.id);
    if flow.labels.is_none() && !expanded_empty {
        let loop_id = flow.id.clone();
        let mut empty = col().w_full().gap(8.0).child(
            text("No label changes")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
        if flow.has_top_level_outcomes {
            empty = empty.child(
                text(
                    "Outcomes are declared at top level in YAML. Switch to YAML mode to edit them.",
                )
                .key("drawer-top-level-outcomes-note")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap()
                .w_full(),
            );
        }
        return empty.child(
            row().child(
                Button::new("Add label changes")
                    .icon(&icons::PLUS)
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        // Expand the moment rows locally without marking the loop dirty until
                        // an actual label or outcome is added.
                        s.loops_ui.labels_section_expanded.insert(loop_id.clone());
                    })
                    .build(&theme.kit)
                    .key("drawer-declare-labels-btn"),
            ),
        );
    }

    let all_moments = moments(flow);
    let start_m = all_moments.iter().find(|m| m.kind == MomentRef::Start);
    let outcome_ms: Vec<&Moment> = all_moments
        .iter()
        .filter(|m| matches!(m.kind, MomentRef::Outcome(_)))
        .collect();
    let ci_ms: Vec<&Moment> = all_moments
        .iter()
        .filter(|m| matches!(m.kind, MomentRef::Green | MomentRef::GreenPr))
        .collect();
    let stop_ms: Vec<&Moment> = all_moments
        .iter()
        .filter(|m| matches!(m.kind, MomentRef::Question | MomentRef::Blocked))
        .collect();

    let mut sec = col().w_full().gap(6.0);

    sec = sec.child(group_divider("At start", theme));
    if let Some(m) = start_m {
        sec = sec.child(drawer_moment_row(
            state,
            flow,
            m,
            &scene.labels,
            problems,
            theme,
        ));
    }

    sec = sec.child(group_divider("Outcomes", theme));
    if flow.has_top_level_outcomes {
        for m in outcome_ms {
            sec = sec.child(drawer_moment_row(
                state,
                flow,
                m,
                &scene.labels,
                problems,
                theme,
            ));
        }
        sec = sec.child(
            text("Outcomes are declared at top level in YAML. Switch to YAML mode to edit them.")
                .key("drawer-top-level-outcomes-note")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap()
                .w_full(),
        );
    } else if outcome_ms.is_empty() {
        let msg = if can_declare_outcomes(flow) {
            "No outcome yet. An outcome is an end of the run that the agent names in its report."
        } else {
            "An issue loop that waits for CI ends when CI passes, so it has no outcomes."
        };
        sec = sec.child(
            text(msg)
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap()
                .w_full(),
        );
    } else {
        for m in outcome_ms {
            sec = sec.child(drawer_moment_row(
                state,
                flow,
                m,
                &scene.labels,
                problems,
                theme,
            ));
        }
    }

    let adding_outcome = state
        .loops_ui
        .outcome_form
        .as_ref()
        .is_some_and(|f| f.editing_name.is_none());
    if can_declare_outcomes(flow) {
        if adding_outcome {
            sec = sec.child(outcome_form_el(state, flow, None, theme));
        } else {
            sec = sec.child(
                row().pt(2.0).child(
                    Button::new("Add outcome")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            s.loops_ui.outcome_form = Some(OutcomeFormState {
                                editing_name: None,
                                name_edit: TextEdit::default(),
                                when_edit: TextEdit::default(),
                                error: None,
                            });
                        })
                        .build(&theme.kit)
                        .key("drawer-add-outcome-btn"),
                ),
            );
        }
    }

    sec = sec.child(group_divider("CI", theme));
    if ci_ms.is_empty() {
        sec = sec.child(
            text("This loop doesn't wait for CI. Turn it on in More settings to change labels when CI passes.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap(),
        );
    } else {
        for m in ci_ms {
            sec = sec.child(drawer_moment_row(
                state,
                flow,
                m,
                &scene.labels,
                problems,
                theme,
            ));
        }
    }

    sec = sec.child(group_divider("Stops", theme));
    for m in stop_ms {
        sec = sec.child(drawer_moment_row(
            state,
            flow,
            m,
            &scene.labels,
            problems,
            theme,
        ));
    }

    sec
}

fn group_divider(label: &str, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .pt(6.0)
        .pb(2.0)
        .gap(8.0)
        .center_y()
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.overlay0),
        )
        .child(el().h(1.0).grow(1.0).fill(theme.colors.border_subtle))
}

fn drawer_moment_row(
    state: &AppState,
    flow: &FlowLoop,
    moment: &Moment,
    labels: &[FlowLabel],
    problems: &[ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let (title, _) = moment_title_and_phrase(moment);
    let item_stream = moment.item_stream(flow.stream.clone());
    let anchor = format!("drawer-row-{}-{}", flow.id, moment.id);
    let is_open = state
        .loops_ui
        .open_moment
        .as_ref()
        .is_some_and(|(lp, m)| lp == &flow.id && *m == moment.kind);
    let has_prob = problems
        .iter()
        .any(|p| problem_place(p) == ProblemPlace::Moment(moment.kind.clone()));

    let mut lead = row()
        .w(128.0)
        .gap(4.0)
        .center_y()
        .child(icon(moment_icon(&moment.kind), 12.0).color(moment_icon_tone(&moment.kind, theme)))
        .child(
            text(title)
                .font(if matches!(moment.kind, MomentRef::Outcome(_)) {
                    theme.mono_sm()
                } else {
                    theme.kit.ty.small_medium
                })
                .color(theme.colors.text)
                .truncate()
                .shrink(),
        );
    if item_stream != flow.stream {
        lead = lead.child(
            row()
                .h(16.0)
                .px(4.0)
                .gap(2.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0)
                .child(icon(stream_icon(&item_stream), 10.0).color(theme.colors.subtext0))
                .child(
                    text(stream_short_label(&item_stream))
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0),
                ),
        );
    }

    let mut changes = row()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .flex_wrap()
        .center_y();
    if moment.change.is_empty() {
        changes = changes.child(
            text("No label changes")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
    } else {
        for add in &moment.change.add {
            changes = changes.child(label_token_el(add, Some("+ "), false, labels, theme));
        }
        for rem in &moment.change.remove {
            changes = changes.child(label_token_el(rem, Some("− "), true, labels, theme));
        }
    }

    let loop_id_click = flow.id.clone();
    let kind_click = moment.kind.clone();
    let anchor_click = anchor.clone();

    let mut row_el = row()
        .key(anchor)
        .w_full()
        .min_h(30.0)
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if is_open {
            theme.colors.surface0
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface0.alpha(0.7))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            open_moment_popover(
                s,
                loop_id_click.clone(),
                kind_click.clone(),
                anchor_click.clone(),
                true,
            );
        })
        .child(lead)
        .child(changes);

    if has_prob {
        row_el = row_el
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(icon(&icons::ALERT, 12.0).color(theme.colors.run_failed));
    }
    row_el
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use usine_rune_core::flow::{FlowLoop, read_flow_loop};

    use super::labels_section;
    use crate::state::AppState;
    use crate::ui::loops::state::OutcomeFormState;

    fn parse_loop(raw: serde_json::Value) -> FlowLoop {
        read_flow_loop("core/review", &raw).expect("valid loop fixture")
    }

    fn mount_labels_section(
        state: AppState,
        view: fn(&AppState, &mut Cx<AppState>) -> El,
    ) -> Runtime<AppState> {
        let mut rt = Runtime::new(state, view, (460.0, 620.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
    }

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn top_level_outcomes_shows_yaml_note_and_hides_add_outcome_button() {
        fn build_flow() -> FlowLoop {
            parse_loop(json!({
                "name": "core/review",
                "trigger": { "on": "github.pr", "label": ["review"] },
                "approval": "none",
                "maxCycles": 3,
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": [] }
                    }
                },
                "outcomes": {
                    "approved": { "when": "Changes look good" }
                },
                "permissions": "write",
                "step": "run",
                "agent": "reviewer",
                "body": "Review the PR."
            }))
        }

        fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let flow = build_flow();
            let scene = s.loops_ui.build_scene_data("core", None);
            col().w(440.0).h(600.0).padding(16.0).child(labels_section(
                s,
                &flow,
                &scene,
                &[],
                &s.theme,
            ))
        }

        assert!(build_flow().has_top_level_outcomes);

        let mut state = AppState::new(PathBuf::from("/tmp/usine-drawer-task-test"), None);
        // Even if outcome_form was left open from another loop, it must not render here.
        state.loops_ui.outcome_form = Some(OutcomeFormState {
            editing_name: None,
            name_edit: TextEdit::default(),
            when_edit: TextEdit::default(),
            error: None,
        });

        let rt = mount_labels_section(state, test_view);
        assert!(
            rt.find("drawer-top-level-outcomes-note").is_some(),
            "expected top-level outcomes YAML note to mount"
        );
        assert!(
            rt.find("drawer-add-outcome-btn").is_none(),
            "Add outcome button must be hidden when has_top_level_outcomes is true"
        );
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t
                == "Outcomes are declared at top level in YAML. Switch to YAML mode to edit them."),
            "expected YAML mode note; got: {texts:?}"
        );
    }

    #[test]
    fn top_level_outcomes_without_labels_block_still_shows_yaml_note() {
        fn build_flow() -> FlowLoop {
            parse_loop(json!({
                "name": "core/review",
                "trigger": { "on": "github.pr", "label": ["review"] },
                "approval": "none",
                "maxCycles": 3,
                "labels": { "_tag": "None" },
                "outcomes": {
                    "approved": { "when": "Changes look good" }
                },
                "permissions": "write",
                "step": "run",
                "agent": "reviewer",
                "body": "Review the PR."
            }))
        }

        fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let flow = build_flow();
            let scene = s.loops_ui.build_scene_data("core", None);
            col().w(440.0).h(600.0).padding(16.0).child(labels_section(
                s,
                &flow,
                &scene,
                &[],
                &s.theme,
            ))
        }

        let flow = build_flow();
        assert!(flow.has_top_level_outcomes);
        assert!(flow.labels.is_none());

        let state = AppState::new(PathBuf::from("/tmp/usine-drawer-task-empty-test"), None);
        let rt = mount_labels_section(state, test_view);
        assert!(rt.find("drawer-top-level-outcomes-note").is_some());
        assert!(rt.find("drawer-add-outcome-btn").is_none());
    }

    #[test]
    fn legacy_loop_without_top_level_outcomes_still_offers_add_outcome_button() {
        fn build_flow() -> FlowLoop {
            parse_loop(json!({
                "name": "core/review",
                "trigger": { "on": "github.pr", "label": ["review"] },
                "approval": "none",
                "maxCycles": 3,
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": [] }
                    }
                },
                "permissions": "write",
                "step": "run",
                "agent": "reviewer",
                "body": "Review the PR."
            }))
        }

        fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let flow = build_flow();
            let scene = s.loops_ui.build_scene_data("core", None);
            col().w(440.0).h(600.0).padding(16.0).child(labels_section(
                s,
                &flow,
                &scene,
                &[],
                &s.theme,
            ))
        }

        assert!(!build_flow().has_top_level_outcomes);

        let state = AppState::new(PathBuf::from("/tmp/usine-drawer-task-legacy-test"), None);
        let rt = mount_labels_section(state, test_view);
        assert!(rt.find("drawer-top-level-outcomes-note").is_none());
        assert!(rt.find("drawer-add-outcome-btn").is_some());
    }
}

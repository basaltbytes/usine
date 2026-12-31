//! More settings section for `LoopDrawer` (`Approval`, `Wait for CI`, `Cycle limit`,
//! `Permissions`, `Check run`, `Priority`, `Step`, and `Selector`).

use rune::{El, TextEdit, col, row, text};
use rune_kit::{NumberField, NumberFieldState, Select, SelectAppearance, SelectOption, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::ConfigProblem;
use usine_rune_core::flow::model::encode_option;
use usine_rune_core::flow::{
    FlowCi, FlowLabels, FlowLoop, FlowSelector, FlowStream, LabelChange, short_name,
};

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Checkbox, SegmentedControl, Switch, reveal_current_option};
use crate::ui::loops::drawer::triggers::{field_problems, problems_list_el, streams};
use crate::ui::loops::fields::{
    field_button, payload_field_picker, picker_shortcut, priority_value,
};
use crate::ui::loops::state::{
    ApprovalMode, FlowSceneData, PayloadPickerTarget, edit_loop_field_and_check,
    edit_loop_full_and_check,
};
use crate::ui::markdown::sanitize_key_segment;

pub(in crate::ui::loops) fn item_access(
    current: Option<&str>,
    on_change: impl Fn(&mut AppState, &str) + Clone + 'static,
    theme: &UsineTheme,
) -> El {
    let selected = if current == Some("shared") {
        "shared"
    } else {
        "exclusive"
    };
    col()
        .w_full()
        .gap(4.0)
        .child(
            text("Item access")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(
            SegmentedControl::new(
                "loop-item-access",
                "Item access",
                [("exclusive", "Exclusive"), ("shared", "Shared")],
                selected,
            )
            .fill()
            .on_pick(move |s, access, _| on_change(s, access))
            .build(theme),
        )
        .child(
            text("Exclusive loops run alone. Shared loops can run together and leave the branch unchanged.")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap(),
        )
}

/// Section 4: More settings (`Approval`, `Wait for CI`, `Cycle limit`, `Permissions`, `Check run`,
/// `Priority`, `Step`, `Selector`).
pub fn settings_section(
    state: &AppState,
    project_id: &str,
    flow: &FlowLoop,
    scene: &FlowSceneData,
    problems: &[ConfigProblem],
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let mut sec = col().w_full().gap(12.0);

    if streams::takes_items(state, &flow.stream) {
        let id = flow.id.clone();
        sec = sec.child(item_access(
            flow.item.as_deref(),
            move |s, mode| {
                if let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&id) {
                    lp.item = Some(mode.to_owned());
                    edit_loop_full_and_check(s, &id, lp);
                }
            },
            theme,
        ));
        if let Some(err) = problems_list_el(&field_problems(problems, "item"), theme) {
            sec = sec.child(err);
        }
    }

    // 1. Approval (mode is stored explicitly so typing "none"/"required" inside CEL never unmounts)
    let loop_id_app = flow.id.clone();
    let approval_seg = SegmentedControl::new(
        "drawer-approval-seg",
        "Approval",
        [
            (ApprovalMode::None, "Not required"),
            (ApprovalMode::Required, "Always required"),
            (ApprovalMode::Condition, "Condition"),
        ],
        state.loops_ui.approval_mode,
    )
    .fill()
    .on_pick(move |s, mode, _| {
        let next = match mode {
            ApprovalMode::None => "none".to_owned(),
            ApprovalMode::Required => "required".to_owned(),
            ApprovalMode::Condition => {
                let existing = s.loops_ui.approval_cel_edit.text.trim().to_owned();
                if existing.is_empty() {
                    s.loops_ui.approval_cel_edit = TextEdit::new("true");
                    "true".to_owned()
                } else {
                    existing
                }
            }
        };
        s.loops_ui.approval_mode = mode;
        edit_loop_field_and_check(s, &loop_id_app, "approval", Some(Value::String(next)));
    })
    .build(theme);

    let mut approval_block = col()
        .w_full()
        .gap(4.0)
        .child(
            text("Approval")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(approval_seg);

    if state.loops_ui.approval_mode == ApprovalMode::Condition {
        let loop_id_cel = flow.id.clone();
        let picker_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Approval);
        let cel_input = TextInput::new(&state.loops_ui.approval_cel_edit)
            .placeholder("CEL condition returning bool")
            .width(None)
            .on_edit(|s: &mut AppState| &mut s.loops_ui.approval_cel_edit)
            .on_change(move |s: &mut AppState, _| {
                let raw = s.loops_ui.approval_cel_edit.text.clone();
                edit_loop_field_and_check(s, &loop_id_cel, "approval", Some(Value::String(raw)));
            })
            .build(&theme.kit)
            .on_key_preview(picker_shortcut(PayloadPickerTarget::Approval))
            .key("drawer-approval-cel");
        approval_block = approval_block.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(col().grow(1.0).child(cel_input))
                .child(
                    field_button(state, PayloadPickerTarget::Approval, "Fields", theme)
                        .key("drawer-approval-fields-btn"),
                ),
        );
        if picker_open {
            approval_block = approval_block.child(payload_field_picker(
                state,
                flow,
                PayloadPickerTarget::Approval,
                theme,
            ));
        }
    }
    if let Some(err) = problems_list_el(&field_problems(problems, "approval"), theme) {
        approval_block = approval_block.child(err);
    }
    sec = sec.child(approval_block);

    // 2. Wait for CI
    let ci_enabled = flow.ci.is_some();
    let loop_id_ci = flow.id.clone();
    let fix_loops = || {
        let loops = scene.effective_loops.iter();
        loops.filter(|lp| lp.stream.is_item_stream())
    };
    let default_fix = fix_loops()
        .find(|lp| lp.id == flow.id)
        .or_else(|| fix_loops().next())
        .map(|lp| lp.id.clone())
        .unwrap_or_else(|| flow.id.clone());
    let ci_switch = Switch::new("Wait for CI after the agent pushes", ci_enabled)
        .show_label()
        .on_toggle(move |s: &mut AppState| {
            if let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&loop_id_ci) {
                if lp.ci.is_some() {
                    lp.ci = None;
                    if let Some(labels) = lp.labels.as_mut() {
                        labels.on_green = None;
                        labels.on_green_pr = None;
                    }
                } else {
                    lp.ci = Some(FlowCi {
                        fix_loop: default_fix.clone(),
                        timeout_seconds: 1800,
                    });
                    s.loops_ui.ci_timeout_num = NumberFieldState::new(Some(30.0));
                    let stored_green = s
                        .loops_ui
                        .current_loop(&loop_id_ci)
                        .and_then(|(_, stored_lp)| stored_lp.labels.as_ref())
                        .map(|sl| (sl.on_green.clone(), sl.on_green_pr.clone()));
                    let labels = lp.labels.get_or_insert_with(FlowLabels::default);
                    if labels.on_green.is_none() {
                        labels.on_green = stored_green
                            .as_ref()
                            .and_then(|(g, _)| g.clone())
                            .or_else(|| Some(LabelChange::default()));
                    }
                    if lp.stream == FlowStream::Issue && labels.on_green_pr.is_none() {
                        labels.on_green_pr = stored_green.and_then(|(_, pr)| pr);
                    }
                }
                edit_loop_full_and_check(s, &loop_id_ci, lp);
            }
        })
        .build(theme)
        .key("drawer-ci-switch");

    let mut ci_block = col().w_full().gap(8.0).child(ci_switch);
    if let Some(ci) = &flow.ci {
        let fix_options: Vec<SelectOption> = fix_loops()
            .map(|lp| SelectOption::new(lp.id.clone(), short_name(&lp.id).to_owned()))
            .collect();
        let loop_id_fix = flow.id.clone();
        let fix_select = Select::options("drawer-ci-fix-select", fix_options)
            .appearance(SelectAppearance::Field)
            .fill()
            .match_trigger_width()
            .label("Fix loop")
            .current(Some(&ci.fix_loop))
            .open_state(&state.loops_ui.fix_loop_select, |s: &mut AppState| {
                &mut s.loops_ui.fix_loop_select
            })
            .on_choose(move |s: &mut AppState, val, _| {
                if let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&loop_id_fix)
                    && let Some(c) = lp.ci.as_mut()
                {
                    c.fix_loop = val.to_owned();
                    edit_loop_full_and_check(s, &loop_id_fix, lp);
                }
            })
            .build(&theme.kit, overlays);
        reveal_current_option(overlays, "drawer-ci-fix-select", &ci.fix_loop);

        let loop_id_to = flow.id.clone();
        let timeout_num = NumberField::new(&state.loops_ui.ci_timeout_num)
            .label("Timeout (min)")
            .range(1.0..=1440.0)
            .step(5.0)
            .integer()
            .allow_empty(false)
            .suffix("min")
            .stepper(true)
            .width(None)
            .on_edit(|s: &mut AppState| &mut s.loops_ui.ci_timeout_num)
            .on_change(move |s: &mut AppState, val| {
                if let Some(mins) = val
                    && let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&loop_id_to)
                    && let Some(c) = lp.ci.as_mut()
                {
                    c.timeout_seconds = (mins.round().clamp(1.0, 1440.0) as u64) * 60;
                    edit_loop_full_and_check(s, &loop_id_to, lp);
                }
            })
            .build(&theme.kit)
            .key("drawer-ci-timeout");

        ci_block = ci_block.child(
            row()
                .w_full()
                .gap(8.0)
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .gap(4.0)
                        .child(
                            text("Fix loop")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text_muted),
                        )
                        .child(fix_select),
                )
                .child(
                    col()
                        .w(136.0)
                        .gap(4.0)
                        .child(
                            text("Timeout (min)")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text_muted),
                        )
                        .child(timeout_num),
                ),
        );
    }
    if let Some(err) = problems_list_el(&field_problems(problems, "ci"), theme) {
        ci_block = ci_block.child(err);
    }
    sec = sec.child(ci_block);

    // 3. Cycle limit & Permissions side by side
    let loop_id_cyc = flow.id.clone();
    let cycles_field = NumberField::new(&state.loops_ui.max_cycles_num)
        .label("Cycle limit")
        .range(1.0..=10_000.0)
        .step(1.0)
        .integer()
        .allow_empty(false)
        .stepper(true)
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.loops_ui.max_cycles_num)
        .on_change(move |s: &mut AppState, val| {
            if let Some(v) = val {
                let n = v.round().clamp(1.0, 10_000.0) as u64;
                edit_loop_field_and_check(s, &loop_id_cyc, "maxCycles", Some(Value::from(n)));
            }
        })
        .build(&theme.kit)
        .key("drawer-max-cycles");

    let permissions = if flow.permissions == "read" {
        "read"
    } else {
        "write"
    };
    let loop_id_perm = flow.id.clone();
    let perm_seg = SegmentedControl::new(
        "drawer-permissions-seg",
        "Permissions",
        [("write", "Write"), ("read", "Read")],
        permissions,
    )
    .fill()
    .on_pick(move |s, next, _| {
        edit_loop_field_and_check(
            s,
            &loop_id_perm,
            "permissions",
            Some(Value::String(next.to_owned())),
        );
    })
    .build(theme);

    sec = sec.child(
        row()
            .w_full()
            .gap(12.0)
            .child(
                col()
                    .w(140.0)
                    .gap(4.0)
                    .child(
                        text("Cycle limit")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(cycles_field),
            )
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(4.0)
                    .child(
                        text("Permissions")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(perm_seg),
            ),
    );
    if let Some(err) = problems_list_el(&field_problems(problems, "cycles"), theme) {
        sec = sec.child(err);
    }
    if let Some(err) = problems_list_el(&field_problems(problems, "permissions"), theme) {
        sec = sec.child(err);
    }

    // 4. Check run (PR loops only)
    if flow.stream == FlowStream::Pr {
        let loop_id_chk = flow.id.clone();
        let check = flow.raw["check"].clone();
        let check_input = TextInput::new(&state.loops_ui.check_edit)
            .placeholder("e.g. usine/review (blank for none)")
            .width(None)
            .on_edit(|s: &mut AppState| &mut s.loops_ui.check_edit)
            .on_change(move |s: &mut AppState, _| {
                let trimmed = s.loops_ui.check_edit.text.trim().to_owned();
                let val = encode_option(
                    &check,
                    (!trimmed.is_empty()).then_some(Value::String(trimmed)),
                );
                edit_loop_field_and_check(s, &loop_id_chk, "check", Some(val));
            })
            .build(&theme.kit)
            .key("drawer-check-input");
        sec = sec.child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Check run")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .child(check_input),
        );
        if let Some(err) = problems_list_el(&field_problems(problems, "check"), theme) {
            sec = sec.child(err);
        }
    }

    // 5. Priority & Step
    let loop_id_pri = flow.id.clone();
    let priority = flow.raw["priority"].clone();
    let priority_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Priority);
    let priority_input = TextInput::new(&state.loops_ui.priority_edit)
        .placeholder("0 (int or CEL)")
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.loops_ui.priority_edit)
        .on_change(move |s: &mut AppState, _| {
            let val = priority_value(&priority, &s.loops_ui.priority_edit.text);
            edit_loop_field_and_check(s, &loop_id_pri, "priority", Some(val));
        })
        .build(&theme.kit)
        .on_key_preview(picker_shortcut(PayloadPickerTarget::Priority))
        .key("drawer-priority-input");

    let loop_id_step = flow.id.clone();
    let step_input = TextInput::new(&state.loops_ui.step_edit)
        .placeholder("run")
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.loops_ui.step_edit)
        .on_change(move |s: &mut AppState, _| {
            let step_val = s.loops_ui.step_edit.text.trim().to_owned();
            edit_loop_field_and_check(s, &loop_id_step, "step", Some(Value::String(step_val)));
        })
        .build(&theme.kit)
        .key("drawer-step-input");

    sec = sec.child(
        row()
            .w_full()
            .gap(12.0)
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(4.0)
                    .child(
                        text("Priority")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(6.0)
                            .child(col().grow(1.0).min_w(0.0).child(priority_input))
                            .child(
                                field_button(state, PayloadPickerTarget::Priority, "Fields", theme)
                                    .key("drawer-priority-fields-btn"),
                            ),
                    ),
            )
            .child(
                col()
                    .w(140.0)
                    .gap(4.0)
                    .child(
                        text("Step")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(step_input),
            ),
    );
    if priority_open {
        sec = sec.child(payload_field_picker(
            state,
            flow,
            PayloadPickerTarget::Priority,
            theme,
        ));
    }
    if let Some(err) = problems_list_el(&field_problems(problems, "priority"), theme) {
        sec = sec.child(err);
    }
    if let Some(err) = problems_list_el(&field_problems(problems, "step"), theme) {
        sec = sec.child(err);
    }

    // 6. Workers (optional target worker checkboxes)
    let selected_workers = flow.workers.clone().unwrap_or_default();
    let mut worker_choices: Vec<String> = state
        .configuration
        .as_ref()
        .map(|cfg| cfg.workers.iter().map(|w| w.name.clone()).collect())
        .unwrap_or_default();
    for worker in &selected_workers {
        if !worker_choices.iter().any(|existing| existing == worker) {
            worker_choices.push(worker.clone());
        }
    }
    if !worker_choices.is_empty() {
        let mut workers_col = col()
            .w_full()
            .gap(6.0)
            .child(
                text("Workers")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_secondary),
            )
            .child(
                text("Unchecked = any worker that the agent allows.")
                    .font(theme.kit.ty.small)
                    .color(theme.detail_ink)
                    .wrap(),
            );
        for worker in worker_choices {
            let checked = selected_workers.iter().any(|entry| entry == &worker);
            let loop_id_worker = flow.id.clone();
            let worker_c = worker.clone();
            workers_col = workers_col.child(
                Checkbox::new(worker.clone(), checked)
                    .on_toggle(move |s| {
                        if let Some((mut lp, _, _)) =
                            s.loops_ui.effective_loop_pair(&loop_id_worker)
                        {
                            let list = lp.workers.get_or_insert_with(Vec::new);
                            if let Some(pos) = list.iter().position(|entry| entry == &worker_c) {
                                list.remove(pos);
                            } else {
                                list.push(worker_c.clone());
                            }
                            if list.is_empty() {
                                lp.workers = None;
                            }
                            edit_loop_full_and_check(s, &loop_id_worker, lp);
                        }
                    })
                    .build(theme)
                    .key(format!("drawer-worker-{}", sanitize_key_segment(&worker))),
            );
        }
        if let Some(err) = problems_list_el(&field_problems(problems, "workers"), theme) {
            workers_col = workers_col.child(err);
        }
        sec = sec.child(workers_col);
    }

    // 7. Selector (repos checkboxes + tags summary)
    let project_repos = state
        .configuration
        .as_ref()
        .and_then(|c| c.projects.iter().find(|p| p.id == project_id))
        .map(|p| p.repositories.clone())
        .or_else(|| {
            state
                .project_by_id(project_id)
                .map(|p| p.repositories.clone())
        })
        .unwrap_or_default();

    if !project_repos.is_empty()
        || flow
            .selector
            .as_ref()
            .and_then(|s| s.tags.as_ref())
            .is_some()
    {
        let selected_repos = flow
            .selector
            .as_ref()
            .and_then(|s| s.repos.as_ref())
            .cloned()
            .unwrap_or_default();
        let mut sel_col = col()
            .w_full()
            .gap(6.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .justify_between()
                    .child(
                        text("Repositories")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(
                        field_button(state, PayloadPickerTarget::Selector, "Copy field", theme)
                            .key("drawer-selector-fields-btn"),
                    ),
            )
            .child(
                text("Unchecked = all project repositories.")
                    .font(theme.kit.ty.small)
                    .color(theme.detail_ink)
                    .wrap(),
            );
        if state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Selector) {
            sel_col = sel_col.child(payload_field_picker(
                state,
                flow,
                PayloadPickerTarget::Selector,
                theme,
            ));
        }
        for repo in project_repos {
            let checked = selected_repos.iter().any(|r| r.eq_ignore_ascii_case(&repo));
            let loop_id_repo = flow.id.clone();
            let repo_c = repo.clone();
            sel_col = sel_col.child(
                Checkbox::new(repo.clone(), checked)
                    .on_toggle(move |s| {
                        if let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&loop_id_repo)
                        {
                            let sel = lp.selector.get_or_insert_with(FlowSelector::default);
                            let list = sel.repos.get_or_insert_with(Vec::new);
                            if let Some(pos) =
                                list.iter().position(|r| r.eq_ignore_ascii_case(&repo_c))
                            {
                                list.remove(pos);
                            } else {
                                list.push(repo_c.clone());
                            }
                            if list.is_empty() {
                                sel.repos = None;
                            }
                            if sel.is_empty() {
                                lp.selector = None;
                            }
                            edit_loop_full_and_check(s, &loop_id_repo, lp);
                        }
                    })
                    .build(theme)
                    .key(format!("drawer-repo-{repo}")),
            );
        }
        if let Some(tags) = flow
            .selector
            .as_ref()
            .and_then(|s| s.tags.as_ref())
            .filter(|t| !t.is_empty())
        {
            sel_col = sel_col.child(
                text(format!("Tags: {}", tags.join(", ")))
                    .font(theme.mono_sm())
                    .color(theme.colors.text_muted),
            );
        }
        sec = sec.child(sel_col);
    }

    sec
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::commands::AppCommand;
    use usine_rune_core::flow::{StoredEntity, new_loop_template, read_flow_loop};

    #[test]
    fn choosing_shared_checks_the_new_access_mode_with_the_server() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new("/tmp/usine-item-access".into(), Some(tx));
        let value = new_loop_template("core", "review", "reviewer");
        let flow = read_flow_loop("core/review", &value).unwrap();
        state.loops_ui.stored_loops.insert(
            flow.id.clone(),
            (
                StoredEntity {
                    can: None,
                    value,
                    text: String::new(),
                    number: 1,
                },
                flow,
            ),
        );
        let mut rt = Runtime::new(
            state,
            |s, _| {
                let (flow, _, _) = s.loops_ui.effective_loop_pair("core/review").unwrap();
                let scene = s.loops_ui.build_scene_data("core", None);
                settings_section(s, "core", &flow, &scene, &[], &s.theme, &mut Vec::new())
            },
            (500.0, 1400.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.settle_all();
        rt.click("loop-item-access/segment1");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv().unwrap(),
            AppCommand::CheckLoopDraft { value: Some(value), .. } if value["item"] == "shared"
        ));
    }

    #[test]
    fn toggling_a_worker_checkbox_checks_the_targeted_workers_with_the_server() {
        use usine_rune_core::api::types::{ConfigurationView, WorkerConfigurationView};

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new("/tmp/usine-loop-workers".into(), Some(tx));
        state.configuration = Some(ConfigurationView {
            workers: vec![
                WorkerConfigurationView {
                    name: "worker-a".to_owned(),
                    kind: "local".to_owned(),
                    ..WorkerConfigurationView::default()
                },
                WorkerConfigurationView {
                    name: "worker-b".to_owned(),
                    kind: "local".to_owned(),
                    ..WorkerConfigurationView::default()
                },
            ],
            ..ConfigurationView::default()
        });
        let value = new_loop_template("core", "review", "reviewer");
        let flow = read_flow_loop("core/review", &value).unwrap();
        state.loops_ui.stored_loops.insert(
            flow.id.clone(),
            (
                StoredEntity {
                    can: None,
                    value,
                    text: String::new(),
                    number: 1,
                },
                flow,
            ),
        );
        let mut rt = Runtime::new(
            state,
            |s, _| {
                let (flow, _, _) = s.loops_ui.effective_loop_pair("core/review").unwrap();
                let scene = s.loops_ui.build_scene_data("core", None);
                settings_section(s, "core", &flow, &scene, &[], &s.theme, &mut Vec::new())
            },
            (500.0, 1400.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.settle_all();
        rt.click("drawer-worker-worker-a");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv().unwrap(),
            AppCommand::CheckLoopDraft { value: Some(value), .. }
                if value["workers"] == serde_json::json!(["worker-a"])
        ));
    }
}

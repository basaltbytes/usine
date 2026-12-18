use super::repositories::request_missing_repo_labels;
use super::{
    LANE_ITEM_STATES, LaneDraft, LaneSourceDraft, clear_lane_inputs, ensure_project_object,
    form_project_lanes, form_project_repositories, lane_drafts_to_value,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{github_label_chip, item_state_icon};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{field_divider, field_problem, settings_card};
use rune::{Color, Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use std::collections::HashMap;
use usine_rune_core::api::types::RepositoryLabelView;

pub(super) fn project_label_suggestions(
    state: &AppState,
    project_id: &str,
    repositories: &[String],
) -> (Vec<RepositoryLabelView>, HashMap<String, String>) {
    let mut by_lower: HashMap<String, RepositoryLabelView> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    let mut insert_label = |name: &str, color: Option<&str>, description: Option<&str>| {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return;
        }
        let key = trimmed.to_ascii_lowercase();
        if let Some(existing) = by_lower.get_mut(&key) {
            if existing.color.is_empty()
                && let Some(c) = color
            {
                existing.color = c.to_owned();
            }
        } else {
            order.push(key.clone());
            by_lower.insert(
                key,
                RepositoryLabelView {
                    name: trimmed.to_owned(),
                    color: color.unwrap_or("").to_owned(),
                    description: description.map(ToOwned::to_owned),
                },
            );
        }
    };

    // 1. Live GitHub labels fetched via `LoadRepositoryLabels`.
    for repo in repositories {
        if let Some(labels) = state.config_catalog.repo_labels.get(repo) {
            for lbl in labels {
                insert_label(&lbl.name, Some(&lbl.color), lbl.description.as_deref());
            }
        }
    }

    // 2. Declared labels from configuration repositories matching this project.
    if let Some(cfg) = state.configuration.as_ref() {
        for repo in repositories {
            if let Some(repo_cfg) = cfg
                .repositories
                .iter()
                .find(|r| r.name.eq_ignore_ascii_case(repo))
            {
                for lbl in &repo_cfg.declared_labels {
                    insert_label(
                        &lbl.name,
                        lbl.color.as_deref(),
                        lbl.description.as_deref(),
                    );
                }
            }
        }
    }

    // 3. Cached board project labels if already loaded.
    if let Some(proj) = state.project_by_id(project_id)
        && let Some(labels) = &proj.labels
    {
        for lbl in labels {
            insert_label(&lbl.name, lbl.color.as_deref(), lbl.description.as_deref());
        }
    }

    let mut color_map = HashMap::new();
    let mut list = Vec::with_capacity(order.len());
    for key in order {
        if let Some(item) = by_lower.remove(&key) {
            if !item.color.is_empty() {
                color_map.insert(key, item.color.clone());
            }
            list.push(item);
        }
    }
    (list, color_map)
}

// ---------------------------------------------------------------------------
// Shared Project Form Body (used by New Project wizard & Project Settings)
// ---------------------------------------------------------------------------

pub(super) fn state_source_chip(
    key: String,
    state_name: &str,
    removable: bool,
    on_remove: Option<impl Fn(&mut AppState) + 'static>,
    theme: &UsineTheme,
) -> El {
    let tone = theme.colors.item_state_tone(state_name);
    let glyph = item_state_icon("", state_name);

    let mut chip = row()
        .key(key.clone())
        .h(22.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(tone.alpha(0.13))
        .border(1.0, tone.alpha(0.32))
        .child(icon(glyph, 12.0).color(tone).a11y_hidden())
        .child(
            text(state_name.to_owned())
                .font(theme.mono_sm())
                .color(tone)
                .single_line(),
        );

    if removable
        && let Some(cb) = on_remove
    {
        chip = chip.child(
            row()
                .key(format!("{key}-rm"))
                .role("button")
                .label(format!("Remove {state_name}"))
                .size(14.0, 14.0)
                .center()
                .radius(7.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(Color::WHITE.alpha(0.12))
                .on_press(cb)
                .child(icon(&icons::CLOSE, 10.0).color(tone).a11y_hidden()),
        );
    }
    chip
}

fn removable_label_chip(
    key: String,
    label_name: &str,
    hex_color: Option<&str>,
    disabled: bool,
    on_remove: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let mut wrap = row()
        .key(key.clone())
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .pr(4.0)
        .radius(999.0)
        .fill(theme.colors.surface0.alpha(0.45))
        .border(1.0, theme.colors.border_subtle)
        .child(github_label_chip(label_name, hex_color, theme));

    if !disabled {
        wrap = wrap.child(
            row()
                .key(format!("{key}-rm"))
                .role("button")
                .label(format!("Remove {label_name}"))
                .size(16.0, 16.0)
                .center()
                .radius(8.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.run_failed.alpha(0.18))
                .on_press(on_remove)
                .child(
                    icon(&icons::CLOSE, 10.0)
                        .color(theme.colors.subtext0)
                        .a11y_hidden(),
                ),
        );
    }
    wrap
}

pub(super) fn board_lanes_card(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let safe_id = sanitize_key_segment(project_id);
    let busy = ed.saving;
    let lanes = form_project_lanes(&ed.form_value);
    let selected_repos = form_project_repositories(&ed.form_value);
    let (label_suggestions, color_map) =
        project_label_suggestions(state, project_id, &selected_repos);

    let missing_label_repos: Vec<String> = selected_repos
        .iter()
        .filter(|r| !state.config_catalog.repo_labels.contains_key(*r))
        .cloned()
        .collect();
    let loading_labels = selected_repos
        .iter()
        .any(|r| state.config_catalog.repo_labels_loading.contains(r));

    let mut header_actions = row().gap(6.0).center_y();
    if !missing_label_repos.is_empty() {
        let repos_to_load = missing_label_repos.clone();
        header_actions = header_actions.child(
            Button::new(if loading_labels {
                "Loading labels…"
            } else {
                "Load GitHub labels"
            })
            .icon(&icons::REFRESH)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .disabled(loading_labels)
            .on_press(move |s: &mut AppState| {
                request_missing_repo_labels(s, &repos_to_load);
            })
            .build(&theme.kit)
            .key(format!("project-load-labels-{safe_id}")),
        );
    }
    let id_add_top = project_id.to_owned();
    let repos_on_add = selected_repos.clone();
    header_actions = header_actions.child(
        Button::new("Add lane")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press(move |s: &mut AppState| {
                let mut next = form_project_lanes(&s.entity_editor.form_value);
                next.push(LaneDraft {
                    name: String::new(),
                    sources: Vec::new(),
                });
                let obj = ensure_project_object(s, &id_add_top);
                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                s.entity_editor.dirty = true;
                request_missing_repo_labels(s, &repos_on_add);
            })
            .build(&theme.kit)
            .key(format!("project-add-lane-top-{safe_id}")),
    );

    let mut body = col().w_full().gap(12.0);
    if let Some(err) = field_problem(state, "lanes") {
        body = body.child(
            text(err.to_owned())
                .role("alert")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }

    if lanes.is_empty() {
        body = body.child(
            row()
                .w_full()
                .px(12.0)
                .py(12.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust.alpha(0.45))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("No board lanes configured. Add lanes to group issues and pull requests by label or GitHub state.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        );
    } else {
        let count = lanes.len();
        for (idx, lane) in lanes.iter().enumerate() {
            let name_key = format!("project.lane.{idx}.name");
            let name_edit = ed
                .form_inputs
                .get(&name_key)
                .cloned()
                .unwrap_or_else(|| TextEdit::new(lane.name.clone()));
            let name_key_edit = name_key.clone();
            let name_key_change = name_key.clone();
            let seed_lane_name = lane.name.clone();
            let id_lane_name = project_id.to_owned();

            let lane_name_err = field_problem(state, &format!("lanes.{idx}.name"));
            let lane_name_input = TextInput::new(&name_edit)
                .placeholder("Lane name (e.g. Ready, In progress, Done)")
                .width(None)
                .invalid(lane_name_err.is_some())
                .read_only(busy)
                .on_edit(move |s: &mut AppState| {
                    let current = form_project_lanes(&s.entity_editor.form_value)
                        .get(idx)
                        .map(|l| l.name.clone())
                        .unwrap_or_else(|| seed_lane_name.clone());
                    s.entity_editor
                        .form_inputs
                        .entry(name_key_edit.clone())
                        .or_insert_with(|| TextEdit::new(current))
                })
                .on_change(move |s: &mut AppState, _| {
                    let val = s.entity_editor.form_input(&name_key_change).text.clone();
                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                    if let Some(slot) = next.get_mut(idx) {
                        slot.name = val;
                    }
                    let obj = ensure_project_object(s, &id_lane_name);
                    obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                    s.entity_editor.dirty = true;
                })
                .build(&theme.kit)
                .key(format!("project-lane-name-{safe_id}-{idx}"));

            let id_up = project_id.to_owned();
            let id_down = project_id.to_owned();
            let id_rm = project_id.to_owned();

            let top_row = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    row()
                        .h(22.0)
                        .px(7.0)
                        .center()
                        .radius(4.0)
                        .fill(theme.colors.surface1.alpha(0.65))
                        .child(
                            text(format!("#{}", idx + 1))
                                .font(theme.tabular_sm())
                                .color(theme.colors.subtext1),
                        ),
                )
                .child(col().grow(1.0).shrink().min_w(140.0).child(lane_name_input))
                .child(
                    IconButton::new(&icons::ARROW_UP)
                        .label(format!("Move lane {} up", idx + 1))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy || idx == 0)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx > 0 && idx < next.len() {
                                next.swap(idx, idx - 1);
                                let obj = ensure_project_object(s, &id_up);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-up-{safe_id}-{idx}")),
                )
                .child(
                    IconButton::new(&icons::ARROW_DOWN)
                        .label(format!("Move lane {} down", idx + 1))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy || idx + 1 >= count)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx + 1 < next.len() {
                                next.swap(idx, idx + 1);
                                let obj = ensure_project_object(s, &id_down);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-down-{safe_id}-{idx}")),
                )
                .child(
                    IconButton::new(&icons::TRASH)
                        .label(format!("Remove lane {}", idx + 1))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx < next.len() {
                                next.remove(idx);
                                let obj = ensure_project_object(s, &id_rm);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-rm-{safe_id}-{idx}")),
                );

            // Active source chips
            let mut active_sources = row().w_full().gap(6.0).flex_wrap().center_y();
            if lane.sources.is_empty() {
                active_sources = active_sources.child(
                    text("No sources yet — add a label or item state below.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
            } else {
                for (s_idx, src) in lane.sources.iter().enumerate() {
                    let id_rm_src = project_id.to_owned();
                    match src {
                        LaneSourceDraft::Label(lbl) => {
                            let hex = color_map.get(&lbl.to_ascii_lowercase()).map(String::as_str);
                            active_sources = active_sources.child(removable_label_chip(
                                format!("project-lane-{safe_id}-{idx}-lbl-{s_idx}"),
                                lbl,
                                hex,
                                busy,
                                move |s: &mut AppState| {
                                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                                    if let Some(l) = next.get_mut(idx)
                                        && s_idx < l.sources.len()
                                    {
                                        l.sources.remove(s_idx);
                                        let obj = ensure_project_object(s, &id_rm_src);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                },
                                theme,
                            ));
                        }
                        LaneSourceDraft::State(st) => {
                            active_sources = active_sources.child(state_source_chip(
                                format!("project-lane-{safe_id}-{idx}-st-{s_idx}"),
                                st,
                                !busy,
                                Some(move |s: &mut AppState| {
                                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                                    if let Some(l) = next.get_mut(idx)
                                        && s_idx < l.sources.len()
                                    {
                                        l.sources.remove(s_idx);
                                        let obj = ensure_project_object(s, &id_rm_src);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                }),
                                theme,
                            ));
                        }
                    }
                }
            }

            // Quick state selector pills
            let mut state_pills = row().w_full().gap(5.0).flex_wrap().center_y().child(
                text("States:")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            );
            for &st in LANE_ITEM_STATES {
                let active = lane
                    .sources
                    .iter()
                    .any(|s| matches!(s, LaneSourceDraft::State(cur) if cur == st));
                let id_toggle_st = project_id.to_owned();
                let st_owned = st.to_owned();
                let mut pill = row()
                    .key(format!("project-lane-state-{safe_id}-{idx}-{st}"))
                    .role("checkbox")
                    .label(st.to_owned())
                    .h(22.0)
                    .px(8.0)
                    .gap(4.0)
                    .center_y()
                    .radius(theme.kit.radius.xs)
                    .border(
                        1.0,
                        if active {
                            theme.colors.mauve.alpha(0.55)
                        } else {
                            theme.colors.border_subtle
                        },
                    )
                    .fill(if active {
                        theme.colors.mauve.alpha(0.16)
                    } else {
                        theme.colors.crust.alpha(0.45)
                    })
                    .child(
                        text(st.to_owned())
                            .font(theme.mono_sm())
                            .color(if active {
                                theme.colors.mauve
                            } else {
                                theme.colors.subtext0
                            }),
                    );
                if busy {
                    pill = pill.opacity(0.5);
                } else {
                    pill = pill
                        .cursor(Cursor::Pointer)
                        .focusable(true)
                        .hover_fill(theme.colors.mauve.alpha(0.12))
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if let Some(l) = next.get_mut(idx) {
                                if let Some(pos) = l
                                    .sources
                                    .iter()
                                    .position(|src| matches!(src, LaneSourceDraft::State(cur) if cur == &st_owned))
                                {
                                    l.sources.remove(pos);
                                } else {
                                    l.sources.push(LaneSourceDraft::State(st_owned.clone()));
                                }
                                let obj = ensure_project_object(s, &id_toggle_st);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                s.entity_editor.dirty = true;
                            }
                        });
                }
                state_pills = state_pills.child(pill);
            }

            // Inline label input + Add button
            let new_lbl_key = format!("project.lane.{idx}.new_label");
            let new_lbl_edit = ed.form_input(&new_lbl_key);
            let new_lbl_key_edit = new_lbl_key.clone();
            let new_lbl_key_submit = new_lbl_key.clone();
            let new_lbl_key_btn = new_lbl_key.clone();
            let id_lbl_submit = project_id.to_owned();
            let id_lbl_btn = project_id.to_owned();

            let add_label_action = move |s: &mut AppState, key: &str, pid: &str| {
                let raw = s.entity_editor.form_input(key).text.clone();
                let trimmed = raw.trim().to_owned();
                if trimmed.is_empty() {
                    return;
                }
                let mut next = form_project_lanes(&s.entity_editor.form_value);
                if let Some(l) = next.get_mut(idx) {
                    let exists = l.sources.iter().any(|src| {
                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&trimmed))
                    });
                    if !exists {
                        l.sources.push(LaneSourceDraft::Label(trimmed));
                        let obj = ensure_project_object(s, pid);
                        obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                        s.entity_editor.dirty = true;
                    }
                }
                s.entity_editor
                    .form_inputs
                    .insert(key.to_owned(), TextEdit::default());
            };

            let label_input_row = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(
                    col().grow(1.0).shrink().min_w(160.0).child(
                        TextInput::new(&new_lbl_edit)
                            .placeholder("Add GitHub label name…")
                            .width(None)
                            .read_only(busy)
                            .on_edit(move |s: &mut AppState| {
                                s.entity_editor.form_input_mut(new_lbl_key_edit.clone())
                            })
                            .on_submit(move |s: &mut AppState, _| {
                                add_label_action(s, &new_lbl_key_submit, &id_lbl_submit);
                            })
                            .build(&theme.kit)
                            .key(format!("project-lane-lbl-input-{safe_id}-{idx}")),
                    ),
                )
                .child(
                    Button::new("Add label")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(busy || new_lbl_edit.text.trim().is_empty())
                        .on_press(move |s: &mut AppState| {
                            add_label_action(s, &new_lbl_key_btn, &id_lbl_btn);
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-lbl-add-{safe_id}-{idx}")),
                );

            let mut lane_card = col()
                .key(format!("project-lane-card-{safe_id}-{idx}"))
                .w_full()
                .padding(12.0)
                .gap(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.28))
                .border(1.0, theme.colors.border_subtle)
                .child(top_row);

            if let Some(err) = lane_name_err {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed)
                        .wrap(),
                );
            }

            lane_card = lane_card.child(active_sources);

            if let Some(err) = field_problem(state, &format!("lanes.{idx}.sources")) {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed)
                        .wrap(),
                );
            }

            lane_card = lane_card
                .child(field_divider(theme))
                .child(state_pills)
                .child(label_input_row);

            // Clickable label suggestions from `config_catalog.repo_labels` & declared labels
            let available_suggestions: Vec<&RepositoryLabelView> = label_suggestions
                .iter()
                .filter(|lbl| {
                    !lane.sources.iter().any(|src| {
                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&lbl.name))
                    })
                })
                .collect();
            if !available_suggestions.is_empty() {
                let mut sug_row = row().w_full().gap(5.0).flex_wrap().center_y().child(
                    text("Suggestions:")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
                for (sug_idx, lbl) in available_suggestions.into_iter().take(16).enumerate() {
                    let lbl_name = lbl.name.clone();
                    let id_sug = project_id.to_owned();
                    let color_opt = (!lbl.color.is_empty()).then_some(lbl.color.as_str());
                    let mut sug_btn = row()
                        .key(format!("project-lane-sug-{safe_id}-{idx}-{sug_idx}"))
                        .role("button")
                        .label(format!("Add label {}", lbl.name))
                        .radius(999.0)
                        .child(github_label_chip(&lbl.name, color_opt, theme));
                    if busy {
                        sug_btn = sug_btn.opacity(0.5);
                    } else {
                        sug_btn = sug_btn
                            .cursor(Cursor::Pointer)
                            .focusable(true)
                            .hover_fill(Color::WHITE.alpha(0.08))
                            .on_press(move |s: &mut AppState| {
                                let mut next = form_project_lanes(&s.entity_editor.form_value);
                                if let Some(l) = next.get_mut(idx) {
                                    let exists = l.sources.iter().any(|src| {
                                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&lbl_name))
                                    });
                                    if !exists {
                                        l.sources.push(LaneSourceDraft::Label(lbl_name.clone()));
                                        let obj = ensure_project_object(s, &id_sug);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                }
                            });
                    }
                    sug_row = sug_row.child(sug_btn);
                }
                lane_card = lane_card.child(sug_row);
            }

            body = body.child(lane_card);
        }
    }

    settings_card(
        "Board lanes",
        Some("Lane labels apply to every repository in the project. Order determines column order on the Board."),
        Some(header_actions),
        body,
        theme,
    )
}

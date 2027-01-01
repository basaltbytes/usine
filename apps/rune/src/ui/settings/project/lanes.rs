use super::reorder;
use super::repositories::request_missing_repo_labels;
use super::{
    LANE_ITEM_STATES, clear_lane_inputs, ensure_project_object, form_project_lanes,
    form_project_repositories,
};
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    Checkbox, Pill, TYPED_LABEL, ValueChoice, ValueSelect, compact_empty_state, item_state_icon,
    quiet_label_pill, surface_card,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{field_problem, settings_card};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{
    Button, ButtonVariant, Combobox, ComboboxState, ControlSize, IconButton, IconButtonVariant,
    TextInput,
};
use std::collections::HashMap;
use usine_rune_core::api::types::RepositoryLabelView;
use usine_rune_core::flow::{FlowLane, FlowLaneSource, lanes_array_json};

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
                    insert_label(&lbl.name, lbl.color.as_deref(), lbl.description.as_deref());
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

const ADD_LABEL: &str = "Add label";
const LABELS_W: f32 = 280.0;
/// Fits the names of the rows of a lane, so that what they have starts at one line.
const ROW_NAME_W: f32 = 48.0;
/// The height of a line in a row of a lane.
const LINE_H: f32 = 24.0;

/// A state that a lane lists, in the look of its labels.
pub(super) fn state_source_chip(state_name: &str, theme: &UsineTheme) -> El {
    Pill::new(state_name)
        .icon(item_state_icon("", state_name), theme.colors.text_muted)
        .build(theme)
}

/// Changes the lane at `index` of the form.
fn change_lane(
    state: &mut AppState,
    project_id: &str,
    index: usize,
    change: impl FnOnce(&mut FlowLane),
) {
    let mut lanes = form_project_lanes(&state.entity_editor.form_value);
    let Some(lane) = lanes.get_mut(index) else {
        return;
    };
    change(lane);
    let project = ensure_project_object(state, project_id);
    project.insert("lanes".to_owned(), lanes_array_json(&lanes));
    state.entity_editor.changed();
}

fn has_label(lane: &FlowLane, name: &str) -> bool {
    lane.sources.iter().any(|source| {
        matches!(source, FlowLaneSource::Label { label, .. } if label.eq_ignore_ascii_case(name))
    })
}

fn is_state(source: &FlowLaneSource, name: &str) -> bool {
    matches!(source, FlowLaneSource::State { state, .. } if state == name)
}

fn add_label_key(project_id: &str, index: usize) -> String {
    format!(
        "project-lane-add-label-{}-{index}",
        sanitize_key_segment(project_id)
    )
}

/// A select of the labels that `lane` doesn't have, or any other label. It adds what it gets.
fn add_label_select(
    state: &AppState,
    project_id: &str,
    index: usize,
    lane: &FlowLane,
    labels: &[RepositoryLabelView],
) -> Combobox<AppState> {
    let theme = &state.theme;
    let choices = labels.iter().filter(|label| !has_label(lane, &label.name));
    let choices = choices
        .map(|label| ValueChoice::new(&label.name, &label.name).dot(theme.label_ink(&label.color)));
    let project = project_id.to_owned();
    let trigger = Button::new(ADD_LABEL)
        .icon(&icons::PLUS)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .build(&theme.kit);
    ValueSelect::new(add_label_key(project_id, index), ADD_LABEL, &TYPED_LABEL)
        .choices(choices)
        .build_in_form(state, move |s, name, _| {
            change_lane(s, &project, index, |lane| {
                if !has_label(lane, name) {
                    lane.sources.push(FlowLaneSource::label(name.to_owned()));
                }
            });
        })
        .disabled(state.entity_editor.is_writing())
        .width(LABELS_W)
        .trigger(trigger)
}

/// Shows the labels to add to a lane while their list is open.
pub(super) fn mount_labels(state: &AppState, project_id: &str, overlays: &mut Vec<El>) {
    let editor = &state.entity_editor;
    let lists = &editor.value_lists;
    let is_open = |index: &usize| {
        let list = lists.get(&add_label_key(project_id, *index));
        list.is_some_and(ComboboxState::is_open)
    };
    let lanes = form_project_lanes(&editor.form_value);
    if let Some(index) = (0..lanes.len()).find(is_open) {
        let repositories = form_project_repositories(&editor.form_value);
        let (labels, _) = project_label_suggestions(state, project_id, &repositories);
        add_label_select(state, project_id, index, &lanes[index], &labels)
            .mount(&state.theme, overlays);
    }
}

/// A row of a lane: its name, and `items` in as many lines as they need.
fn lane_row(name: &'static str, gap: f32, items: Vec<El>, theme: &UsineTheme) -> El {
    let name = text(name)
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted);
    row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(
            row()
                .w(ROW_NAME_W)
                .h(LINE_H)
                .shrink_by(0.0)
                .center_y()
                .child(name),
        )
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .min_h(LINE_H)
                .gap(gap)
                .flex_wrap()
                .center_y()
                .children(items),
        )
}

fn labels_row(
    state: &AppState,
    project_id: &str,
    index: usize,
    lane: &FlowLane,
    labels: &[RepositoryLabelView],
    colors: &HashMap<String, String>,
) -> El {
    let theme = &state.theme;
    let busy = state.entity_editor.is_writing();
    let safe_id = sanitize_key_segment(project_id);
    let sources = lane.sources.iter().enumerate();
    let chips = sources.filter_map(|(position, source)| {
        let FlowLaneSource::Label { label: name, .. } = source else {
            return None;
        };
        let color = colors.get(&name.to_ascii_lowercase()).map(String::as_str);
        let key = format!("project-lane-{safe_id}-{index}-lbl-{position}");
        let mut chip = quiet_label_pill(name, color, theme);
        if !busy {
            let project = project_id.to_owned();
            chip = chip.removable(
                format!("{key}-rm"),
                format!("Remove {name}"),
                move |s: &mut AppState| {
                    change_lane(s, &project, index, |lane| {
                        if position < lane.sources.len() {
                            lane.sources.remove(position);
                        }
                    });
                },
                theme,
            );
        }
        Some(chip.build(theme).key(key))
    });
    let mut items: Vec<_> = chips.collect();
    let add = add_label_select(state, project_id, index, lane, labels);
    // Alone, the icon of the button starts where a label would.
    let inset = if items.is_empty() { -12.0 } else { -6.0 };
    items.push(add.build_trigger(&theme.kit).shrink_by(0.0).ml(inset));
    lane_row("Labels", 6.0, items, theme)
}

fn states_row(state: &AppState, project_id: &str, index: usize, lane: &FlowLane) -> El {
    let theme = &state.theme;
    let safe_id = sanitize_key_segment(project_id);
    let boxes = LANE_ITEM_STATES.iter().map(|&name| {
        let project = project_id.to_owned();
        let listed = lane.sources.iter().any(|source| is_state(source, name));
        Checkbox::new(name, listed)
            .disabled(state.entity_editor.is_writing())
            .on_toggle(move |s| {
                change_lane(s, &project, index, |lane| {
                    if listed {
                        lane.sources.retain(|source| !is_state(source, name));
                    } else {
                        lane.sources.push(FlowLaneSource::state(name.to_owned()));
                    }
                });
            })
            .build(theme)
            .key(format!("project-lane-state-{safe_id}-{index}-{name}"))
    });
    lane_row("States", 16.0, boxes.collect(), theme)
}

pub(super) fn board_lanes_card(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let safe_id = sanitize_key_segment(project_id);
    let busy = ed.is_writing();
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
                next.push(FlowLane::default());
                let obj = ensure_project_object(s, &id_add_top);
                obj.insert("lanes".to_owned(), lanes_array_json(&next));
                s.entity_editor.changed();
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
                .color(theme.ink(theme.colors.run_failed))
                .wrap(),
        );
    }

    if lanes.is_empty() {
        body = body.child(surface_card(row(), theme).w_full().px(12.0).py(12.0).child(
            compact_empty_state(
                "No board lanes. Add a lane to group items by label or state.",
                theme,
            ),
        ));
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
                    change_lane(s, &id_lane_name, idx, |lane| lane.name = val);
                })
                .build(&theme.kit)
                .key(format!("project-lane-name-{safe_id}-{idx}"));

            let id_rm = project_id.to_owned();

            let top_row = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(reorder::handle(
                    format!("project-lane-drag-{safe_id}-{idx}"),
                    idx,
                    count,
                    busy,
                    theme,
                ))
                .child(
                    text(format!("{}", idx + 1))
                        .font(theme.tabular_xs())
                        .color(theme.detail_ink)
                        .w(16.0),
                )
                .child(col().grow(1.0).shrink().min_w(140.0).child(lane_name_input))
                .child(
                    IconButton::new(&icons::ARROW_UP)
                        .label(format!("Move lane {} up", idx + 1))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy || idx == 0)
                        .on_press(move |s: &mut AppState| {
                            reorder::move_lane(s, idx, idx.saturating_sub(1));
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
                            reorder::move_lane(s, idx, idx + 1);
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
                                obj.insert("lanes".to_owned(), lanes_array_json(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.changed();
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-rm-{safe_id}-{idx}")),
                );

            let mut lane_card = surface_card(col(), theme)
                .key(format!("project-lane-card-{safe_id}-{idx}"))
                .w_full()
                .padding(12.0)
                .gap(12.0)
                .child(top_row);

            if let Some(err) = lane_name_err {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_failed))
                        .wrap(),
                );
            }

            lane_card = lane_card
                .child(labels_row(
                    state,
                    project_id,
                    idx,
                    lane,
                    &label_suggestions,
                    &color_map,
                ))
                .child(states_row(state, project_id, idx, lane));

            if let Some(err) = field_problem(state, &format!("lanes.{idx}.sources")) {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_failed))
                        .wrap(),
                );
            }

            body = body.child(reorder::drop_target(
                lane_card,
                idx,
                count,
                ed.lane_drop_slot,
                theme,
            ));
        }
    }

    settings_card(
        "Board lanes",
        Some("Order sets Board column order."),
        Some(header_actions),
        body,
        theme,
    )
}

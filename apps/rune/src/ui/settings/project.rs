//! New Project wizard (`Route::NewProject`) and Project Settings (`Route::ProjectSettings`).

mod lanes;
mod reorder;
mod repositories;

use rune::{DragAutoScroll, El, Tx, col, row, text};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use usine_rune_core::api::types::ConfigProjectView;
use usine_rune_core::flow::{FlowLane, FlowLaneSource, lanes_array_json};

use crate::commands::ids;
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::UsineTheme;
use crate::ui::components::{compact_empty_state, quiet_label_pill};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, create_entity_panel, dispatch_entity_save,
    entity_editor_shell, fact_row, field_divider, settings_card, settings_page,
};
use crate::ui::settings::tabs::project_settings_tabs;
use lanes::{board_lanes_card, mount_labels, project_label_suggestions, state_source_chip};
use repositories::{identity_and_repos_card, project_repositories_card};

/// Valid `LaneItemState` values matching `packages/config/src/board.ts`.
const LANE_ITEM_STATES: &[&str] = &[
    "issue-open",
    "pr-open",
    "pr-merged",
    "issue-closed",
    "pr-closed",
];

// ---------------------------------------------------------------------------
// Form-value helpers & strict JSON serialization
// ---------------------------------------------------------------------------

fn ensure_project_object<'a>(state: &'a mut AppState, id: &str) -> &'a mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = json!({
            "id": id,
            "name": "",
            "repositories": [],
            "lanes": [],
        });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

fn form_project_name(form: &Value) -> String {
    form.get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn form_project_repositories(form: &Value) -> Vec<String> {
    form.get("repositories")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn form_project_lanes(form: &Value) -> Vec<FlowLane> {
    form.get("lanes")
        .and_then(|lanes| serde_json::from_value(lanes.clone()).ok())
        .unwrap_or_default()
}

fn clear_lane_inputs(state: &mut AppState) {
    state
        .entity_editor
        .form_inputs
        .retain(|k, _| !k.starts_with("project.lane."));
}

/// Project labels are managed as separate entities.
pub(crate) fn build_project_json(form: &Value, id: &str) -> Value {
    let mut out = form.as_object().cloned().unwrap_or_default();
    out.remove("labels");
    out.insert("id".to_owned(), Value::String(id.trim().to_owned()));
    out.insert(
        "name".to_owned(),
        Value::String(form_project_name(form).trim().to_owned()),
    );

    let mut seen_repos: HashSet<String> = HashSet::new();
    let repos: Vec<Value> = form_project_repositories(form)
        .into_iter()
        .filter_map(|r| {
            let trimmed = r.trim().to_owned();
            if trimmed.is_empty() {
                return None;
            }
            let canon = trimmed.to_ascii_lowercase();
            seen_repos.insert(canon).then_some(Value::String(trimmed))
        })
        .collect();
    out.insert("repositories".to_owned(), Value::Array(repos));

    let mut lanes = form_project_lanes(form);
    for lane in &mut lanes {
        lane.name = lane.name.trim().to_owned();
        let mut seen_sources = HashSet::new();
        lane.sources.retain_mut(|source| match source {
            FlowLaneSource::Label { label, .. } => {
                *label = label.trim().to_owned();
                !label.is_empty()
                    && seen_sources.insert(format!("label:{}", label.to_ascii_lowercase()))
            }
            FlowLaneSource::State { state, .. } => {
                LANE_ITEM_STATES.contains(&state.as_str())
                    && seen_sources.insert(format!("state:{state}"))
            }
            FlowLaneSource::Other(_) => true,
        });
    }
    out.insert("lanes".to_owned(), lanes_array_json(&lanes));

    if let Some(branches) = form.get("release_branches").and_then(Value::as_array) {
        let cleaned: Vec<Value> = branches
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Value::String(s.to_owned()))
            .collect();
        if cleaned.is_empty() {
            out.remove("release_branches");
        } else {
            out.insert("release_branches".to_owned(), Value::Array(cleaned));
        }
    }

    Value::Object(out)
}

fn project_loop_references(state: &AppState, project_id: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let prefix = format!("{project_id}/");
    let mut refs: Vec<String> = cfg
        .loops
        .iter()
        .filter(|lp| lp.project_prefix() == project_id)
        .map(|lp| lp.name.clone())
        .collect();
    for q in &cfg.quarantined_loops {
        if q.name.starts_with(&prefix) && !refs.contains(&q.name) {
            refs.push(q.name.clone());
        }
    }
    refs
}

fn project_form_body(
    state: &AppState,
    project_id: &str,
    can_edit_identity: bool,
    theme: &UsineTheme,
) -> El {
    col()
        .key(format!(
            "project-form-body-{}",
            sanitize_key_segment(project_id)
        ))
        .w_full()
        .gap(20.0)
        .child(identity_and_repos_card(
            state,
            project_id,
            can_edit_identity,
            theme,
        ))
        .child(board_lanes_card(state, project_id, theme))
}

fn project_read_body(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let cfg_proj: Option<&ConfigProjectView> = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id));
    let display_name = cfg_proj
        .map(|p| p.name.as_str())
        .or_else(|| state.project_by_id(project_id).map(|p| p.display_name()))
        .unwrap_or(project_id);
    let repos = cfg_proj
        .map(|p| p.repositories.clone())
        .unwrap_or_else(|| form_project_repositories(&state.entity_editor.form_value));
    let (_, color_map) = project_label_suggestions(state, project_id, &repos);

    let facts_card = settings_card(
        "Project details",
        None,
        None,
        col()
            .w_full()
            .gap(4.0)
            .child(fact_row(
                "Display name",
                text(display_name.to_owned())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Project ID",
                text(project_id.to_owned())
                    .font(theme.mono_sm())
                    .color(theme.colors.text_secondary),
                theme,
            )),
        theme,
    );

    let lanes = cfg_proj
        .map(|p| p.lanes.iter().map(FlowLane::from).collect())
        .unwrap_or_else(|| form_project_lanes(&state.entity_editor.form_value));

    let mut lanes_list = col().w_full().gap(8.0);
    if lanes.is_empty() {
        lanes_list = lanes_list.child(compact_empty_state("No board lanes configured.", theme));
    } else {
        for (idx, lane) in lanes.iter().enumerate() {
            let mut chips = row().gap(6.0).flex_wrap().center_y();
            for src in &lane.sources {
                match src {
                    FlowLaneSource::Other(_) => continue,
                    FlowLaneSource::Label { label: lbl, .. } => {
                        let hex = color_map.get(&lbl.to_ascii_lowercase()).map(String::as_str);
                        chips = chips.child(quiet_label_pill(lbl, hex, theme).build(theme));
                    }
                    FlowLaneSource::State { state: st, .. } => {
                        chips = chips.child(state_source_chip(st, theme));
                    }
                }
            }
            lanes_list = lanes_list.child(
                row()
                    .w_full()
                    .py(6.0)
                    .gap(12.0)
                    .center_y()
                    .flex_wrap()
                    .child(
                        text(format!("{}. {}", idx + 1, lane.name))
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                    )
                    .child(chips),
            );
            if idx + 1 < lanes.len() {
                lanes_list = lanes_list.child(field_divider(theme));
            }
        }
    }

    col()
        .w_full()
        .gap(20.0)
        .child(facts_card)
        .child(settings_card("Board lanes", None, None, lanes_list, theme))
}

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::NewProject`.
pub fn new_project_view(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    let id = state.entity_editor.identifier.clone();
    mount_labels(state, &id, overlays);
    let form_body = project_form_body(state, &id, true, theme);

    let content = create_entity_panel(
        state,
        EditorLayout::Page(vec![]),
        "project",
        "New project",
        "Project ID",
        "my-project",
        "Use lowercase letters, numbers, and hyphens.",
        form_body,
        move |s: &mut AppState| {
            let proj_id = s.entity_editor.identifier.clone();
            let payload = build_project_json(&s.entity_editor.form_value, &proj_id);
            dispatch_entity_save(s, payload);
        },
        |s: &mut AppState, tx: &mut Tx| {
            if !s.asks_for_tab(tx) {
                s.entity_editor.reset();
            }
            s.follow_link(ids::NAV_OVERVIEW, tx);
        },
        Some(ids::NAV_OVERVIEW),
        theme,
    );

    settings_page(state, "new-project-scroll", content, theme)
        .scroll_drag_auto_scroll(DragAutoScroll::default().on_pointer_drag(true))
}

/// Renders `Route::ProjectSettings`.
pub fn settings_view(
    state: &AppState,
    project: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    mount_labels(state, project, overlays);
    let is_admin = state.is_admin();
    let can_edit = state.can_edit_entity("project", Some(project));
    let history = Route::ProjectHistory {
        project: project.to_owned(),
    };

    let display_title = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project))
        .map(|p| p.name.clone())
        .or_else(|| {
            state
                .project_by_id(project)
                .map(|p| p.display_name().to_owned())
        })
        .unwrap_or_else(|| project.to_owned());

    let cfg = EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: display_title,
        subtitle: None,
        file_path: None,
        kind: "project".to_owned(),
        identifier: project.to_owned(),
        can_edit,
        can_delete: is_admin,
        direct_edit: true,
        history_route: state.can_access_route(&history).then_some(history),
        references: project_loop_references(state, project),
        allow_text_toggle: true,
        hidden_draft_paths: Vec::new(),
    };

    let form_body = project_form_body(state, project, is_admin, theme);
    let read_body = project_read_body(state, project, theme);
    let project_for_save = project.to_owned();

    let editor = entity_editor_shell(
        state,
        &cfg,
        EditorLayout::Page(vec![project_settings_tabs(state, project, theme)]),
        Some(read_body),
        form_body,
        move |s: &mut AppState| {
            let payload = build_project_json(&s.entity_editor.form_value, &project_for_save);
            dispatch_entity_save(s, payload);
        },
        theme,
    );

    let page_content = col()
        .key(format!(
            "project-settings-content-{}",
            sanitize_key_segment(project)
        ))
        .w_full()
        .gap(20.0)
        .child(editor)
        .child(project_repositories_card(state, project, theme));

    col()
        .key(format!(
            "project-settings-page-{}",
            sanitize_key_segment(project)
        ))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(
            settings_page(
                state,
                &format!("project-settings-scroll-{project}"),
                page_content,
                theme,
            )
            .scroll_drag_auto_scroll(DragAutoScroll::default().on_pointer_drag(true)),
        )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::{Value, json};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigLaneSourceView, ConfigLaneView, ConfigProjectView, ConfigurationEntityKey,
        ConfigurationEntityView, ConfigurationView, PermissionGrant, PermissionScope,
        RepositoryConfigView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{build_project_json, settings_view};
    use crate::state::{AppState, Route};

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    #[test]
    fn project_settings_show_repository_counts_loops_and_distinct_label_problems() {
        let (rt, _) =
            crate::ui::tests_layout::mount_scene("project-settings", (1360.0, 860.0), |_| {});
        let elements = rt.elements();
        let project = crate::ui::tests_design::keyed(&elements, "nav-project-core");
        assert_eq!(project.help.as_deref(), Some("6 repositories"));
        for (repo, expected) in [
            (
                "core",
                &["1", "All on GitHub", "core/implement, core/review"][..],
            ),
            ("cli", &["Proposed", "No labels", "core/implement"]),
            ("docs", &["Not polled yet", "No loop"]),
            ("web", &["1 missing on GitHub"]),
            ("api", &["1 failed"]),
            ("mobile", &["1 failed, 1 missing on GitHub"]),
        ] {
            let row = crate::ui::tests_design::keyed(
                &elements,
                &format!("project-repo-summary-core-acme_{repo}"),
            );
            for value in expected {
                assert!(elements.iter().any(|e| e.path.starts_with(&row.path) && e.text.as_deref() == Some(*value)), "{repo} should show {value}");
            }
        }
    }

    #[test]
    fn sidebar_omits_the_repository_count_for_a_single_repository() {
        let (rt, _) = crate::ui::tests_layout::mount_scene("board", (1360.0, 860.0), |_| {});
        let elements = rt.elements();
        let project = crate::ui::tests_design::keyed(&elements, "nav-project-core");
        assert_eq!(project.help, None);
    }

    #[test]
    fn build_project_json_normalizes_sources_and_omits_separate_labels() {
        let raw = json!({
            "id": "wrong-id",
            "name": "  Core App  ",
            "repositories": ["acme/web", "ACME/WEB", "acme/api", "  "],
            "lanes": [
                {
                    "name": " Ready ",
                    "sources": [
                        { "label": " ready " },
                        { "label": "READY" },
                        { "state": "issue-open" },
                        { "state": "invalid-state" },
                        { "milestone": "v1" }
                    ]
                }
            ],
            "release_branches": ["changeset-release/*"],
            "labels": [{ "name": "should-not-be-emitted" }],
            "extra_unknown": 42
        });

        let built = build_project_json(&raw, "core");
        let obj = built.as_object().expect("project JSON object");
        assert_eq!(obj.len(), 6);
        assert!(obj.get("labels").is_none());
        assert_eq!(obj["extra_unknown"], 42);
        assert_eq!(obj["id"], json!("core"));
        assert_eq!(obj["name"], json!("Core App"));
        assert_eq!(obj["repositories"], json!(["acme/web", "acme/api"]));
        assert_eq!(
            obj["lanes"],
            json!([{
                "name": "Ready",
                "sources": [{ "label": "ready" }, { "state": "issue-open" }, { "milestone": "v1" }]
            }])
        );
        assert_eq!(obj["release_branches"], json!(["changeset-release/*"]));

        // Omitting empty release_branches
        let minimal = build_project_json(
            &json!({
                "name": "Minimal",
                "repositories": ["acme/web"],
                "lanes": [],
                "release_branches": []
            }),
            "min",
        );
        let min_obj = minimal.as_object().expect("minimal object");
        assert!(min_obj.get("release_branches").is_none());
    }

    #[test]
    fn project_settings_maintainer_sees_read_only_identity_and_editable_lanes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-proj-test"), Some(tx));
        state.route = Route::ProjectSettings {
            project: "core".to_owned(),
        };
        state.session_loaded = true;
        state.session_permissions = vec![PermissionGrant {
            permission: "maintain".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core Platform".to_owned(),
                repositories: vec!["acme/core".to_owned()],
                lanes: vec![ConfigLaneView {
                    name: "Ready".to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: "ready".to_owned(),
                    }],
                }],
                labels: Vec::new(),
                release_branches: Vec::new(),
            }],
            repositories: vec![
                RepositoryConfigView {
                    name: "acme/core".to_owned(),
                    tags: vec!["backend".to_owned()],
                    lanes: Vec::new(),
                    declared_labels: Vec::new(),
                    loops: Vec::new(),
                },
                RepositoryConfigView {
                    name: "acme/unassigned".to_owned(),
                    tags: Vec::new(),
                    lanes: Vec::new(),
                    declared_labels: Vec::new(),
                    loops: Vec::new(),
                },
            ],
            ..ConfigurationView::default()
        });
        state.entity_editor.kind = "project".to_owned();
        state.entity_editor.identifier = "core".to_owned();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("project", "core"),
            value: json!({
                "id": "core",
                "name": "Core Platform",
                "repositories": ["acme/core"],
                "extra": true,
                "lanes": [{ "name": "Ready", "color": "blue", "sources": [{ "label": "ready", "priority": 3 }] }]
            }),
            text: "id: core\nname: Core Platform\n".to_owned(),
            number: 3,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = state
            .entity_editor
            .entity
            .as_ref()
            .expect("entity")
            .value
            .clone();

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(1300.0).child(settings_view(
                state,
                "core",
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1300.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Only instance administrators can rename projects"))
        );
        assert!(texts.iter().any(|t| t.contains("Core Platform")));
        assert!(texts.iter().any(|t| t.contains("acme/core")));
        // Non-admin cannot add repositories, so unassigned picker is absent
        assert!(rt.find("project-add-repo-core-acme_unassigned").is_none());
        // Non-admin maintainer CAN add lanes and toggle states
        assert!(rt.find("project-add-lane-top-core").is_some());

        rt.click("project-lane-state-core-0-pr-open");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.dirty);

        rt.click("entity-save-project-core");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected SaveConfigurationEntity");
        match cmd {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "project");
                assert_eq!(identifier, "core");
                let val = replacement.value.expect("json value");
                assert_eq!(val["extra"], true);
                assert_eq!(val["lanes"][0]["color"], "blue");
                assert_eq!(
                    val["lanes"][0]["sources"],
                    json!([{ "label": "ready", "priority": 3 }, { "state": "pr-open" }])
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    fn lane_editor() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        crate::ui::tests_layout::mount_scene("project-settings", (1360.0, 2000.0), |state| {
            state.entity_editor.form_value["lanes"] = json!([
                {"name": "First", "sources": [{"label": "ready"}]},
                {"name": "Second", "sources": [{"label": "working"}]},
                {"name": "Third", "sources": [{"state": "pr-merged"}], "color": "blue"}
            ]);
        })
    }

    fn drag_above(rt: &mut Runtime<AppState>, from: usize, target: usize) -> (f32, f32) {
        let (x, y) = rt
            .find(&format!("project-lane-drag-core-{from}"))
            .expect("drag handle");
        let (target_x, target_y) = rt
            .find(&format!("project-lane-drag-core-{target}"))
            .expect("target handle");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_move(target_x, target_y);
        rt.frame(1.0 / 60.0);
        (target_x, target_y)
    }

    fn saved_lanes(
        rt: &mut Runtime<AppState>,
        rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> Value {
        rt.click("entity-save-project-core");
        let AppCommand::SaveConfigurationEntity { replacement, .. } =
            rx.try_recv().expect("project save")
        else {
            panic!("expected project save");
        };
        replacement.value.expect("saved project")["lanes"].take()
    }

    #[test]
    fn dragging_in_either_direction_saves_the_lane_just_above_the_target() {
        for (from, target, order) in [(2, 0, [2, 0, 1]), (0, 2, [1, 0, 2])] {
            let (mut rt, mut rx) = lane_editor();
            let lanes = rt.state.entity_editor.form_value["lanes"].clone();
            let (x, y) = drag_above(&mut rt, from, target);
            rt.pointer_up(x, y);
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            assert_eq!(
                saved_lanes(&mut rt, &mut rx),
                json!(order.map(|i: usize| &lanes[i]))
            );
        }
    }

    #[test]
    fn move_buttons_save_the_reordered_lanes_with_their_sources() {
        let (mut rt, mut rx) = lane_editor();
        let lanes = rt.state.entity_editor.form_value["lanes"].clone();
        rt.click("project-lane-down-core-0");
        rt.click("project-lane-up-core-2");
        assert_eq!(
            saved_lanes(&mut rt, &mut rx),
            json!([lanes[1], lanes[2], lanes[0]])
        );
    }

    /// Catches a list without the labels on GitHub or with one that the lane has, a lane that loses a
    /// label of the list or a typed one, and one that gets a label twice.
    #[test]
    fn a_lane_gets_listed_and_typed_labels_once() {
        let (mut rt, mut rx) = lane_editor();
        rt.click("project-lane-add-label-core-0-trigger");
        rt.frame(1.0 / 60.0);
        let labels = &rt.state.config_catalog.repo_labels["acme/core"];
        let expected: Vec<_> = labels.iter().map(|label| label.name.clone()).collect();
        assert_eq!(expected[0], "ready");
        for (index, name) in expected[1..].iter().enumerate() {
            let key = format!("project-lane-add-label-core-0-option-{index}");
            let option = crate::ui::tests_layout::accessibility_node(&rt, &key);
            assert_eq!(option["name"], name.as_str());
        }
        rt.key(rune::Key::Escape.into());
        rt.frame(1.0 / 60.0);
        for label in ["working", "typed by hand", "READY"] {
            crate::ui::tests::enter_value(&mut rt, "project-lane-add-label-core-0", label);
        }
        assert_eq!(
            saved_lanes(&mut rt, &mut rx)[0]["sources"],
            json!([{"label": "ready"}, {"label": "working"}, {"label": "typed by hand"}])
        );
    }

    #[test]
    fn saving_disables_drag_handles_and_ignores_a_drop_already_in_progress() {
        let (mut rt, _rx) = lane_editor();
        let form = rt.state.entity_editor.form_value.clone();
        let (x, y) = drag_above(&mut rt, 2, 0);
        super::dispatch_entity_save(&mut rt.state, form.clone());
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        assert_eq!(rt.state.entity_editor.form_value, form);
        let elements = rt.elements();
        let handle = crate::ui::tests_design::keyed(&elements, "project-lane-drag-core-2");
        assert_eq!(handle.help, None);
    }

    #[test]
    fn new_project_wizard_adds_unassigned_repo_and_dispatches_strict_create_save() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-new-proj-test"), Some(tx));
        state.route = Route::NewProject;
        state.configuration = Some(ConfigurationView {
            repositories: vec![RepositoryConfigView {
                name: "acme/fresh".to_owned(),
                tags: Vec::new(),
                lanes: Vec::new(),
                declared_labels: Vec::new(),
                loops: Vec::new(),
            }],
            ..ConfigurationView::default()
        });
        state.entity_editor.start_create("project", None, None);
        state.entity_editor.identifier = "mobile".to_owned();
        state.entity_editor.create_head = Some(5);
        state.entity_editor.create_step = crate::state::CreateEntityStep::Form;
        state.entity_editor.form_value =
            json!({ "id": "mobile", "name": "Mobile", "repositories": [], "lanes": [] });

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(1200.0).child(super::new_project_view(
                state,
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("project-add-repo-mobile-acme_fresh");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.entity_editor.form_value["repositories"],
            json!(["acme/fresh"])
        );
        // Adding repo also triggers lazy LoadRepositoryLabels for the added repository.
        match rx.try_recv().expect("expected LoadRepositoryLabels") {
            AppCommand::LoadRepositoryLabels { repository } => {
                assert_eq!(repository, "acme/fresh");
            }
            _ => panic!("expected LoadRepositoryLabels"),
        }

        rt.click("entity-save-project-mobile");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected SaveConfigurationEntity") {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "project");
                assert_eq!(identifier, "mobile");
                assert_eq!(replacement.expected, 5);
                let val = replacement.value.expect("project create payload");
                assert_eq!(
                    val,
                    json!({
                        "id": "mobile",
                        "name": "Mobile",
                        "repositories": ["acme/fresh"],
                        "lanes": []
                    })
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }
}

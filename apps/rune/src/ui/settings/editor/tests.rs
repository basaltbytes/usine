use std::path::PathBuf;

use rune::{Cx, El, Env, Key, KeyEvent, Runtime, TextEdit, col, text};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityKey, ConfigurationEntityView,
    EntityConfigProblem, ReloadPreflightCause,
};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::{
    DiffLineKind, EditorLayout, EntityEditorConfig, compute_line_diff, create_entity_panel,
    entity_editor_shell, field_problem, generate_save_token,
};
use crate::state::{AppState, CreateEntityStep, EditorSlot, Route};
use crate::ui::components::{SegmentedControl, Switch};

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

fn make_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-editor-test"), Some(tx));
    state.entity_editor.kind = "agent".to_owned();
    state.entity_editor.identifier = "developer".to_owned();
    state.entity_editor.editing = true;
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("agent", "developer"),
        value: json!({ "harness": "harness-a", "model": "model-1", "effort": "high" }),
        text: "---\nharness: harness-a\nmodel: model-1\n---\nPrompt body\n".to_owned(),
        number: 4,
        quarantine: None,
        can: None,
    });
    state.entity_editor.source_input =
        TextEdit::new("---\nharness: harness-a\nmodel: model-1\n---\nPrompt body\n");
    (state, rx)
}

fn test_config() -> EntityEditorConfig {
    EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: "developer".to_owned(),
        subtitle: Some("Coding agent".to_owned()),
        file_path: Some("agents/developer.md".to_owned()),
        kind: "agent".to_owned(),
        identifier: "developer".to_owned(),
        can_edit: true,
        can_delete: true,
        direct_edit: false,
        history_route: Some(Route::InstanceHistory),
        references: vec!["core/implement".to_owned()],
        allow_text_toggle: true,
        hidden_draft_paths: Vec::new(),
    }
}

fn editor_view(state: &AppState, cx: &mut Cx<AppState>) -> El {
    crate::commands::page::collect(state, cx, |_| editor(state))
}

fn editor(state: &AppState) -> El {
    let theme = &state.theme;
    let cfg = test_config();
    let form = col().key("mock-form-body").child(
        text("Structured Form Body")
            .font(theme.kit.ty.ui)
            .color(theme.colors.text),
    );
    col()
        .w(960.0)
        .h(760.0)
        .padding(16.0)
        .child(entity_editor_shell(
            state,
            &cfg,
            EditorLayout::Page(vec![]),
            None,
            form,
            |s: &mut AppState| {
                super::dispatch_entity_save(s, json!({ "model": "model-2" }));
            },
            theme,
        ))
}

#[test]
fn compute_line_diff_produces_hunks_and_counts() {
    let before = "line1\nline2\nline3\n";
    let after = "line1\nline2-edited\nline3\nline4\n";
    let diff = compute_line_diff(before, after);
    assert!(diff.iter().any(|l| l.kind == DiffLineKind::HunkHeader));
    assert!(
        diff.iter()
            .any(|l| l.kind == DiffLineKind::Removed && l.text == "line2")
    );
    assert!(
        diff.iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "line2-edited")
    );
    assert!(
        diff.iter()
            .any(|l| l.kind == DiffLineKind::Added && l.text == "line4")
    );
    assert!(compute_line_diff(before, before).is_empty());
}

#[test]
fn save_token_is_16_char_hex_and_unique() {
    let a = generate_save_token();
    let b = generate_save_token();
    assert_eq!(a.len(), 16);
    assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(a, b);
}

#[test]
fn entity_editor_toggles_form_and_text_mode_and_dispatches_text_save() {
    let (state, mut rx) = make_state();
    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    assert!(rt.find("mock-form-body").is_some());
    assert!(rt.find("entity-source-textarea-agent-developer").is_none());

    rt.click("entity-mode-toggle-agent-developer");
    rt.frame(1.0 / 60.0);
    assert!(rt.state.entity_editor.text_mode);
    assert!(rt.find("entity-source-textarea-agent-developer").is_some());

    rt.state.entity_editor.source_input = TextEdit::new("updated: true\n");
    rt.click("entity-save-agent-developer");
    rt.frame(1.0 / 60.0);

    let cmd = rx.try_recv().expect("expected SaveConfigurationEntity");
    match cmd {
        AppCommand::SaveConfigurationEntity {
            kind,
            identifier,
            replacement,
        } => {
            assert_eq!(kind, "agent");
            assert_eq!(identifier, "developer");
            assert_eq!(replacement.expected, 4);
            assert_eq!(replacement.text.as_deref(), Some("updated: true\n"));
            assert!(replacement.value.is_none());
            assert_eq!(replacement.save.as_deref().map(str::len), Some(16));
        }
        _ => panic!("expected SaveConfigurationEntity"),
    }
}

#[test]
fn entity_editor_renders_validation_problems_and_matches_field_problem() {
    let (mut state, _rx) = make_state();
    state.entity_editor.write_error = Some(ConfigurationWriteError::ConfigurationInvalid {
        message: "Invalid agent configuration".to_owned(),
        problems: vec![EntityConfigProblem {
            entity: ConfigurationEntityKey::new("agent", "developer"),
            path: vec![json!("model")],
            message: "Model must not be empty".to_owned(),
            expression: None,
            position: None,
        }],
    });

    assert_eq!(
        field_problem(&state, "model"),
        Some("Model must not be empty")
    );
    assert_eq!(field_problem(&state, "effort"), None);

    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Invalid agent configuration"))
    );
    assert!(texts.iter().any(|t| t.contains("agent:developer.model")));
    assert!(texts.iter().any(|t| t.contains("Model must not be empty")));
}

#[test]
fn entity_editor_conflict_shows_diff_and_reloads_latest() {
    let (mut state, _rx) = make_state();
    state.entity_editor.dirty = true;
    state.entity_editor.text_mode = true;
    state.entity_editor.source_input = TextEdit::new("local draft change\n");
    state.entity_editor.write_error = Some(ConfigurationWriteError::StaleRevision {
        expected: 4,
        current: 5,
        message: "stale".to_owned(),
    });
    state.entity_editor.conflict_latest = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("agent", "developer"),
        value: json!({ "harness": "harness-a", "model": "model-2" }),
        text: "---\nharness: harness-a\nmodel: model-2\n---\nPrompt body\n".to_owned(),
        number: 5,
        quarantine: None,
        can: None,
    });

    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Changed since you opened it (rev #4 -> #5)"))
    );
    assert!(texts.iter().any(|t| t.contains("local draft change")));
    assert!(texts.iter().any(|t| t.contains("+ model: model-2")));

    rt.click("entity-conflict-reload-agent-developer");
    rt.frame(1.0 / 60.0);

    assert!(!rt.state.entity_editor.dirty);
    assert!(rt.state.entity_editor.write_error.is_none());
    assert_eq!(
        rt.state.entity_editor.entity.as_ref().map(|e| e.number),
        Some(5)
    );
    assert!(rt.state.entity_editor.source_input.text.contains("model-2"));
}

#[test]
fn entity_editor_renders_restart_required_and_reload_preflight_banners() {
    let (mut state, _rx) = make_state();
    state.entity_editor.write_error = Some(ConfigurationWriteError::RestartRequired {
        message: "Restart needed".to_owned(),
        blocks: vec!["webhooks".to_owned()],
        fields: vec!["webhooks.mode".to_owned()],
    });

    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("Server restart required")));
    assert!(texts.iter().any(|t| t.contains("webhooks.mode")));

    rt.state.entity_editor.write_error = Some(ConfigurationWriteError::ReloadPreflight {
        message: "Worker check failed".to_owned(),
        agents: vec!["developer".to_owned()],
        workers: vec!["build-1".to_owned()],
        cause: ReloadPreflightCause::WorkerCapabilityError {
            worker: "build-1".to_owned(),
            capability: "docker".to_owned(),
            message: "Docker daemon unreachable".to_owned(),
        },
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("Preflight check refused")));
    assert!(texts.iter().any(|t| t.contains("agent: developer")));
    assert!(texts.iter().any(|t| t.contains("worker: build-1")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Docker daemon unreachable"))
    );
}

#[test]
fn entity_editor_delete_confirmation_lists_references_and_dispatches_delete() {
    let (state, mut rx) = make_state();
    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    rt.click("entity-delete-arm-agent-developer");
    rt.frame(1.0 / 60.0);

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("Delete developer?")));
    assert!(texts.iter().any(|t| t.contains("core/implement")));

    rt.state.entity_editor.delete_message = TextEdit::new("retiring old agent");
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("entity-delete-confirm-agent-developer");
    rt.frame(1.0 / 60.0);

    let cmd = rx.try_recv().expect("expected DeleteConfigurationEntity");
    match cmd {
        AppCommand::DeleteConfigurationEntity {
            kind,
            identifier,
            write,
        } => {
            assert_eq!(kind, "agent");
            assert_eq!(identifier, "developer");
            assert_eq!(write.expected, 4);
            assert_eq!(write.message.as_deref(), Some("retiring old agent"));
        }
        _ => panic!("expected DeleteConfigurationEntity"),
    }
}

#[test]
fn create_entity_panel_probes_name_and_primitives_toggle_and_select() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-create-test"), Some(tx));
    state.entity_editor.start_create("agent", None, None);

    fn create_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let theme = &state.theme;
        col()
            .w(800.0)
            .h(600.0)
            .padding(16.0)
            .gap(12.0)
            .child(
                Switch::new("Preview", state.entity_editor.persona_preview)
                    .on_toggle(|s| {
                        s.entity_editor.persona_preview = !s.entity_editor.persona_preview
                    })
                    .build(theme)
                    .key("test-switch"),
            )
            .child(
                SegmentedControl::new(
                    "test-segments",
                    "Letter",
                    [(false, "Alpha"), (true, "Beta")],
                    state.entity_editor.dirty,
                )
                .on_pick(|s, dirty, _| s.entity_editor.dirty = dirty)
                .build(theme),
            )
            .child(create_entity_panel(
                state,
                EditorLayout::Page(vec![]),
                "agent",
                "New agent",
                "Agent name",
                "e.g. reviewer",
                "Lowercase letters and hyphens",
                text("Step 2 body")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text),
                |_| {},
                |_, _| {},
                None,
                theme,
            ))
    }

    let mut rt = Runtime::new(state, create_view, (800.0, 600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    rt.click("test-switch");
    rt.click("test-segments/segment1");
    assert!(rt.state.entity_editor.persona_preview);
    assert!(rt.state.entity_editor.dirty);

    // Enter ignores a name of spaces only, and sends the trimmed name once.
    rt.click("create-entity-name-agent");
    rt.paste("   ");
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(1.0 / 60.0);
    assert!(rx.try_recv().is_err());
    rt.paste("reviewer ");
    rt.key(KeyEvent::from(Key::Enter));
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("create-entity-continue-agent").is_some());
    let cmd = rx.try_recv().expect("expected ProbeConfigurationEntity");
    assert!(matches!(
        cmd,
        AppCommand::ProbeConfigurationEntity { ref kind, ref identifier }
            if kind == "agent" && identifier == "reviewer"
    ));
    assert!(rx.try_recv().is_err());

    rt.state.entity_editor.create_step = CreateEntityStep::Form;
    rt.state.entity_editor.identifier = "reviewer".to_owned();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("create-entity-step-form-agent").is_some());
}

#[test]
fn entity_editor_agent_markdown_mode_toggle_form_conflict_and_readonly_fallback() {
    // M1: Agent Form -> Text produces Markdown frontmatter (not JSON) and Text -> Form clears form_inputs.
    let (mut state, mut rx) = make_state();
    state.entity_editor.dirty = true;
    state.entity_editor.form_value = json!({
        "name": "developer",
        "harness": "primary-harness",
        "model": "primary-model-v2",
        "effort": "high",
        "persona": "Review diffs carefully."
    });
    state.entity_editor.form_inputs.insert(
        "agent.model".to_owned(),
        TextEdit::new("stale-widget-value"),
    );

    let mut rt = Runtime::new(state, editor_view, (960.0, 900.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    rt.click("entity-mode-toggle-agent-developer");
    let AppCommand::CheckConfigurationDraft {
        request,
        draft: ConfigurationDraft::Form { value },
        ..
    } = rx.try_recv().unwrap()
    else {
        panic!("expected form draft")
    };
    assert_eq!(value["model"], "primary-model-v2");
    let markdown = "---\nmodel: primary-model-v2\n---\nReview diffs carefully.";
    rt.update(|s, _| {
        super::apply_draft(
            s,
            request,
            Ok(ConfigurationDraftView {
                key: ConfigurationEntityKey::new("agent", "developer"),
                value,
                text: markdown.into(),
                problems: vec![],
            }),
        )
    });
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.entity_editor.source_input.text, markdown);
    assert!(rt.state.entity_editor.text_mode);

    rt.state.entity_editor.source_input =
        TextEdit::new("---\nmodel: fast-model-v1\n---\nUpdated persona.");
    rt.click("entity-mode-toggle-agent-developer");
    let AppCommand::CheckConfigurationDraft {
        request,
        draft: ConfigurationDraft::Source { text: source },
        ..
    } = rx.try_recv().unwrap()
    else {
        panic!("expected source draft")
    };
    assert!(source.contains("fast-model-v1"));
    rt.update(|s, _| {
        super::apply_draft(
            s,
            request,
            Ok(ConfigurationDraftView {
                key: ConfigurationEntityKey::new("agent", "developer"),
                value: json!({"model":"fast-model-v1","persona":"Updated persona."}),
                text: source,
                problems: vec![],
            }),
        )
    });
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.entity_editor.text_mode);
    assert_eq!(rt.state.entity_editor.form_value["model"], "fast-model-v1");
    assert!(rt.state.entity_editor.form_inputs.is_empty());

    // M1: Conflict card in Form mode renders form_value draft, not stale source_input.
    rt.state.entity_editor.source_input = TextEdit::new("STALE_TEXT_BUFFER_ONLY");
    rt.state.entity_editor.form_value["model"] = json!("form-mode-edited-model");
    rt.state.entity_editor.write_error = Some(ConfigurationWriteError::StaleRevision {
        expected: 4,
        current: 5,
        message: "Head advanced".to_owned(),
    });
    rt.state.entity_editor.conflict_latest = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("agent", "developer"),
        value: json!({
            "name": "developer",
            "harness": "fast-harness",
            "model": "server-model-v5",
            "effort": "medium",
            "persona": "Server persona."
        }),
        text: "---\nmodel: server-model-v5\n---\n\nServer persona.\n".to_owned(),
        number: 5,
        quarantine: None,
        can: None,
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("form-mode-edited-model")));
    assert!(!texts.iter().any(|t| t.contains("STALE_TEXT_BUFFER_ONLY")));

    // M1: Create-mode StaleRevision renders refresh-head button dispatching ProbeConfigurationEntity.
    rt.state.entity_editor.creating = true;
    rt.state.entity_editor.entity = None;
    rt.state.entity_editor.conflict_latest = None;
    rt.state.entity_editor.create_head = Some(9);
    rt.state.entity_editor.write_error = Some(ConfigurationWriteError::StaleRevision {
        expected: 4,
        current: 9,
        message: "Head moved while creating".to_owned(),
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("entity-create-conflict-refresh-agent-developer")
            .is_some()
    );
    rt.click("entity-create-conflict-refresh-agent-developer");
    rt.frame(1.0 / 60.0);
    assert!(matches!(
        rx.try_recv().expect("expected ProbeConfigurationEntity"),
        AppCommand::ProbeConfigurationEntity { ref kind, ref identifier }
            if kind == "agent" && identifier == "developer"
    ));

    // C5: Read-only fallback renders read_body immediately when !can_edit even if entity is None & load_error is 403.
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let mut ro_state = AppState::new(PathBuf::from("/tmp/usine-ro-fallback"), Some(tx2));
    ro_state.entity_editor.kind = "project".to_owned();
    ro_state.entity_editor.identifier = "core".to_owned();
    ro_state.entity_editor.entity = None;
    ro_state.entity_editor.load_error = Some("HTTP 403 Forbidden".to_owned());

    fn ro_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let cfg = EntityEditorConfig {
            slot: EditorSlot::Settings,
            title: "Core".to_owned(),
            subtitle: None,
            file_path: Some("projects/core.yaml".to_owned()),
            kind: "project".to_owned(),
            identifier: "core".to_owned(),
            can_edit: false,
            can_delete: false,
            direct_edit: false,
            history_route: None,
            references: Vec::new(),
            allow_text_toggle: false,
            hidden_draft_paths: Vec::new(),
        };
        let read_body = text("Clean read-only project view")
            .font(state.theme.kit.ty.ui)
            .color(state.theme.colors.text)
            .key("ro-fallback-body");
        col().w(800.0).h(600.0).child(entity_editor_shell(
            state,
            &cfg,
            EditorLayout::Page(vec![]),
            Some(read_body),
            text("Form body")
                .font(state.theme.kit.ty.ui)
                .color(state.theme.colors.text),
            |_| {},
            &state.theme,
        ))
    }

    let mut ro_rt = Runtime::new(ro_state, ro_view, (800.0, 600.0), Env::new(true, 1.0));
    ro_rt.frame(0.0);
    ro_rt.settle_all();
    assert!(ro_rt.find("ro-fallback-body").is_some());
    let ro_texts = collect_texts(&ro_rt);
    assert!(!ro_texts.iter().any(|t| t.contains("HTTP 403")));
}

#[test]
fn view_history_requests_revisions_for_the_open_entity() {
    let (state, mut rx) = make_state();
    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.click("entity-view-history-agent-developer");
    assert!(
        matches!(rx.try_recv().unwrap(), AppCommand::EnterConfigSection {
        section: usine_rune_core::commands::ConfigSection::History {
            kind: Some(kind), identifier: Some(id), ..
        }
    } if kind == "agent" && id == "developer")
    );
}

#[test]
fn invalid_yaml_stays_editable_and_late_diagnostics_do_not_replace_new_edits() {
    let (mut state, mut rx) = make_state();
    let ed = &mut state.entity_editor;
    ed.kind = "worker".into();
    ed.text_mode = true;
    let original_form = ed.form_value.clone();
    let invalid = ConfigurationDraftView {
        key: ConfigurationEntityKey::new("worker", "developer"),
        value: serde_json::Value::Null,
        text: "kind: [".into(),
        problems: vec![usine_rune_core::api::types::ConfigProblem {
            path: vec![json!("kind")],
            message: "Incomplete sequence".into(),
            ..Default::default()
        }],
    };
    let mut live_check = |source: &str, now: f64| {
        state.entity_editor.source_input = TextEdit::new(source);
        state.entity_editor.changed();
        super::poll_draft(&mut state, now, &mut rune::Tx::at(now));
        super::poll_draft(&mut state, now + 0.4, &mut rune::Tx::at(now + 0.4));
        let AppCommand::CheckConfigurationDraft { request, .. } = rx.try_recv().unwrap() else {
            panic!("expected live validation")
        };
        request
    };

    let first = live_check(&invalid.text, 0.0);
    let second = live_check("kind: local", 1.0);
    super::apply_draft(&mut state, first, Ok(invalid.clone()));
    assert!(state.entity_editor.draft_problems.is_empty());
    assert!(matches!(
        &state.entity_editor.draft_check,
        super::DraftCheck::Checking(id) if *id == second
    ));

    state.entity_editor.source_input = TextEdit::new(&invalid.text);
    state.entity_editor.changed();
    super::draft::toggle(&mut state, EditorSlot::Settings);
    let AppCommand::CheckConfigurationDraft { request, .. } = rx.try_recv().unwrap() else {
        panic!("expected source conversion")
    };
    super::apply_draft(
        &mut state,
        second,
        Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new("worker", "developer"),
            value: json!({"kind": "local"}),
            text: "kind: local".into(),
            problems: vec![],
        }),
    );
    assert_eq!(state.entity_editor.form_value, original_form);
    assert!(state.entity_editor.text_mode);

    super::apply_draft(&mut state, request, Ok(invalid));
    assert_eq!(field_problem(&state, "kind"), Some("Incomplete sequence"));
    assert!(state.entity_editor.draft_error.is_none());
    assert!(state.entity_editor.text_mode);
    assert_eq!(state.entity_editor.source_input.text, "kind: [");
}

#[test]
fn editor_shows_only_the_current_revision_author_across_saves_and_conflicts() {
    use usine_rune_core::api::types::ConfigurationRevisionSummary;
    use usine_rune_core::commands::{BackendEvent, EntityRevisions};

    let (mut state, _) = make_state();
    state.deterministic_now_ms = Some(1_796_925_600_000);
    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    assert!(rt.find("entity-view-history-agent-developer").is_some());
    let byline = |rt: &Runtime<AppState>| {
        rt.elements()
            .into_iter()
            .filter(|el| !el.exiting)
            .filter_map(|el| el.text)
            .find(|text| text.starts_with("Changed by"))
    };
    let revision = |name: &str, head, number, actor: Option<&str>| {
        BackendEvent::EntityRevisionsLoaded(EntityRevisions {
            key: ConfigurationEntityKey::new("agent", name),
            head,
            revisions: vec![ConfigurationRevisionSummary {
                number,
                actor: actor.map(str::to_owned),
                time: "2026-12-10T17:48:00Z".into(),
                message: None,
                entities: vec![],
                existing: Vec::new(),
            }],
        })
    };
    let entity = rt.state.entity_editor.entity.clone().expect("loaded agent");
    let load = |number| BackendEvent::ConfigurationEntityLoaded {
        kind: "agent".into(),
        identifier: "developer".into(),
        result: Ok(ConfigurationEntityView {
            number,
            ..entity.clone()
        }),
    };
    let apply = |rt: &mut Runtime<AppState>, event| {
        rt.update(|s, tx| s.apply_backend_event(event, tx));
        rt.frame(0.1);
    };

    assert_eq!(byline(&rt), None);
    for (name, head) in [("other", 4), ("developer", 3)] {
        apply(&mut rt, revision(name, head, 2, None));
        assert_eq!(byline(&rt), None);
    }
    apply(&mut rt, revision("developer", 4, 2, None));
    assert_eq!(byline(&rt).as_deref(), Some("Changed by Local operator ·"));
    assert!(collect_texts(&rt).iter().any(|s| s == "12m ago"));

    rt.click("entity-save-agent-developer");
    let save = rt.state.entity_editor.save_id.clone();
    assert!(save.is_some());
    apply(
        &mut rt,
        BackendEvent::ConfigurationEntitySaved {
            kind: "agent".into(),
            identifier: "developer".into(),
            save,
            result: Ok(serde_json::from_value(json!({"number": 5})).expect("saved revision")),
        },
    );
    assert_eq!(byline(&rt), None);
    apply(&mut rt, load(5));
    assert_eq!(byline(&rt), None);
    apply(&mut rt, revision("developer", 5, 5, Some("Alex")));
    assert_eq!(byline(&rt).as_deref(), Some("Changed by Alex ·"));

    rt.update(|s, _| s.entity_editor.changed());
    apply(&mut rt, load(6));
    assert_eq!(byline(&rt), None);
    apply(&mut rt, revision("developer", 6, 6, Some("Sam")));
    apply(&mut rt, revision("developer", 5, 5, Some("Alex")));
    assert_eq!(byline(&rt).as_deref(), Some("Changed by Sam ·"));
}

#[test]
fn primary_enter_saves_the_active_form_or_source_once() {
    use rune::Mods;
    for text_mode in [false, true] {
        let (mut state, mut rx) = make_state();
        state.entity_editor.text_mode = text_mode;
        let source = state.entity_editor.source_input.text.clone();
        let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.click(if text_mode {
            "entity-source-textarea-agent-developer"
        } else {
            "entity-commit-message-agent-developer"
        });
        for _ in 0..2 {
            rt.key(KeyEvent {
                key: Key::Enter,
                mods: Mods {
                    cmd: true,
                    ..Default::default()
                },
            });
            rt.frame(0.1);
        }
        let mut saves =
            std::iter::from_fn(|| rx.try_recv().ok()).filter_map(|command| match command {
                AppCommand::SaveConfigurationEntity { replacement, .. } => Some(replacement),
                _ => None,
            });
        let saved = saves.next().expect("save while focused in the editor");
        assert_eq!(saved.text, text_mode.then_some(source));
        assert_eq!(
            saved.value,
            (!text_mode).then(|| json!({"model":"model-2"}))
        );
        assert!(saves.next().is_none());
    }
}

#[test]
fn failed_save_explains_the_file_stage_in_the_alert() {
    let (mut state, _) = make_state();
    state.entity_editor.write_error = Some(ConfigurationWriteError::FactoryConfig {
        file: "agents/developer.md".into(),
        stage: "yaml".into(),
        message: "Line 2: incomplete sequence".into(),
    });
    let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
    rt.frame(0.0);
    let elements = rt.elements();
    let alert = elements
        .iter()
        .find(|el| el.role == "alert")
        .expect("save error");
    for expected in [
        "Frontmatter is not valid YAML",
        "agents/developer.md",
        "Line 2: incomplete sequence",
    ] {
        assert!(
            elements
                .iter()
                .any(|el| el.path.starts_with(&alert.path) && el.text.as_deref() == Some(expected)),
            "missing {expected} in the save error"
        );
    }
}

#[test]
fn quarantine_explains_each_file_stage_and_shows_the_failing_expression() {
    use usine_rune_core::api::types::ConfigFileError;
    for (stage, label) in [
        ("read", "Could not read the file"),
        ("yaml", "Frontmatter is not valid YAML"),
        ("frontmatter", "Frontmatter block missing or not closed"),
        ("schema", "Invalid file name or field value"),
        ("expression", "Invalid expression"),
        ("reference", "Unknown agent, repository, or tag"),
    ] {
        let (mut state, _) = make_state();
        let expression = (stage == "expression").then_some("item.number >");
        state
            .entity_editor
            .entity
            .as_mut()
            .expect("loaded entity")
            .quarantine = Some(ConfigFileError {
            stage: stage.into(),
            message: "Cannot load this agent".into(),
            expression: expression.map(str::to_owned),
            ..Default::default()
        });
        let mut rt = Runtime::new(state, editor_view, (960.0, 760.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|text| text == label), "{stage}");
        if let Some(source) = expression {
            assert!(texts.iter().any(|text| text == source));
        }
    }
}

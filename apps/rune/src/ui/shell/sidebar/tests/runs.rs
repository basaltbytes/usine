use usine_rune_core::api::types::NeedView;

use super::*;

#[test]
fn a_run_of_another_project_opens_under_its_own_project() {
    let (mut rt, _rx) = mount("sidebar");
    rt.state.navigate(Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-142".to_owned(),
    });
    refresh(&mut rt);
    click(&mut rt, "nav-run-run-31");
    assert_eq!(
        rt.state.route,
        Route::RunDetail {
            project: Some("billing".to_owned()),
            run_id: "run-31".to_owned(),
        }
    );
}

#[test]
fn a_need_outside_every_project_opens_overview() {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let overview = state.overview.as_mut().expect("overview");
        let budget = NeedView::from_raw(serde_json::json!({
            "_tag": "CycleBudgetNeed",
            "id": "budget-elsewhere",
            "itemLabel": "acme/elsewhere#7",
            "ask": { "id": "ask", "itemKey": "acme/elsewhere#7", "repository": "acme/elsewhere" }
        }));
        overview.set_attention(vec![budget], Vec::new());
    });
    click(&mut rt, "nav-plugins");
    click(&mut rt, "nav-task-acme_elsewhere-7");
    assert_eq!(rt.state.route, Route::Overview);
}

#[test]
fn reopening_an_agent_that_did_not_load_keeps_the_form_being_edited() {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let configuration = state.configuration.as_mut().expect("configuration");
        let name = configuration.agents[0].name.clone();
        configuration.invalid_agents = vec![
            serde_json::from_value(serde_json::json!({
                "name": name, "file": "agents/coding-agent.md", "error": { "message": "Bad YAML" }
            }))
            .expect("invalid agent"),
        ];
        configuration.agents.clear();
    });
    click(&mut rt, "nav-agent-coding-agent");
    assert!(rt.state.entity_editor.text_mode, "only its source can show");

    rt.state.entity_editor.text_mode = false;
    rt.state.entity_editor.changed();
    refresh(&mut rt);
    click(&mut rt, "nav-agent-coding-agent");
    assert!(!rt.state.entity_editor.text_mode);
    assert!(rt.state.entity_editor.has_unsaved_changes());
}

/// A sidebar on the wall clock, with a run and a conversation that just started.
fn live_sidebar() -> Runtime<AppState> {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        state.deterministic_now_ms = None;
        let now = chrono::Utc::now().to_rfc3339();
        state.desk.running.truncate(1);
        state.desk.running[0].attempt.started_at = now.clone();
        state.desk.running[0].run.id = "run-live".to_owned();
        state.conversations.truncate(2);
        state.conversations[1].last_activity = now;
        state.route = Route::Plugins;
    });
    rt.poll = Some(crate::ui::live_clock::poll_live_timers);
    rt
}

#[test]
fn a_conversation_ages_while_the_window_is_idle() {
    let mut rt = live_sidebar();
    click(&mut rt, "section-running/section-header");
    let key = "nav-conversation-conv-2";
    assert_eq!(
        rt.state.live_clocks.current_text(key).as_deref(),
        Some("now")
    );
    rt.frame(1.0);
    assert!(rt.wake_deadline().is_some());
    let later = chrono::Utc::now().timestamp_millis() + 5 * 60_000;
    rt.state.live_clocks.tick_at(later);
    assert_eq!(
        rt.state.live_clocks.current_text(key).as_deref(),
        Some("5m")
    );
}

#[test]
fn folded_sections_leave_the_window_asleep() {
    let mut rt = live_sidebar();
    for section in ["running", "conversations", "projects"] {
        click(&mut rt, &format!("section-{section}/section-header"));
    }
    assert_eq!(rt.state.live_clocks.active_count(), 0);
    for second in 1..5 {
        rt.frame(f64::from(second));
    }
    assert_eq!(rt.wake_deadline(), None);
}

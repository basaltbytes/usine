use crate::ui::tests::open_page;
use usine_rune_core::api::types::NeedView;

use super::*;

#[test]
fn a_run_of_another_project_opens_under_its_own_project() {
    let (mut rt, _rx) = mount("sidebar");
    open_page(
        &mut rt.state,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-142".to_owned(),
        },
    );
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
fn the_work_of_a_removed_project_stays_listed_and_counted() {
    let (rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        // The project's own read outlives it in the cache.
        assert!(state.projects.contains_key("billing"));
        let Some(FactoryOverview::Ready { projects, .. }) = &mut state.overview else {
            panic!("expected a configured instance");
        };
        projects.retain(|project| project.project_id() != "billing");
    });
    assert!(rt.find("nav-run-run-27").is_some());
    let header = &node(&rt, "section-running")["children"][0];
    let keys = rt.elements().into_iter().filter_map(|e| e.key);
    let rows = keys.filter(|key| key.starts_with("nav-run-") || key.starts_with("nav-task-"));
    assert_eq!(header["description"], format!("{} items", rows.count()));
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
    let wake = rt.wake_deadline().expect("a wake") - rt.clock();
    assert!(wake <= 60.0, "the age would lag by {wake} s");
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
    for section in ["running", "conversations"] {
        click(&mut rt, &format!("section-{section}/section-header"));
    }
    for second in 1..5 {
        rt.frame(f64::from(second));
    }
    assert_eq!(rt.wake_deadline(), None);
}

/// The words of the row `key`, from the left.
fn row_words(rt: &Runtime<AppState>, key: &str) -> Vec<String> {
    let under = |path: &str| path.split('/').any(|part| part == key);
    let shown = rt.elements().into_iter().filter(|e| under(&e.path));
    shown.filter_map(|e| e.text).collect()
}

/// Catches a row that says the wrong thing about what waits, and one whose time a screen reader
/// reads out again each minute.
#[test]
fn a_row_ends_with_its_time_or_with_what_it_waits_for() {
    let (rt, _rx) = mount("sidebar-running-attention");
    for (key, end, spoken) in [
        ("nav-run-run-2017", "Approval", "Approval"),
        ("nav-run-run-2005", "Failed", "Failed"),
        ("nav-task-acme_usine-1998", "Budget used", "Budget used"),
        ("nav-run-run-2016", "4m", "Running"),
        ("nav-run-run-2041", "22m", "Running"),
    ] {
        let words = row_words(&rt, key);
        assert_eq!(words.last().map(String::as_str), Some(end), "{key}");
        let row = node(&rt, key);
        assert_eq!(row["description"], spoken, "{key}");
        assert!(
            row["name"]
                .as_str()
                .is_some_and(|name| name.starts_with('#'))
        );
    }
}

/// Catches a question that reads as a failure, whose text is nowhere.
#[test]
fn a_question_is_not_a_failure() {
    let (mut rt, _rx) = mount_scene("sidebar-running-attention", SIZE, |state| {
        let needs = state.overview.as_ref().expect("overview").needs_you();
        let mut needs = needs.to_vec();
        needs[1].raw["failure"] = serde_json::json!({
            "_tag": "QuestionFailure", "question": "Which port?", "message": "Asked"
        });
        let overview = state.overview.as_mut().expect("overview");
        overview.set_attention(needs, Vec::new());
    });
    let key = "nav-run-run-2005";
    let words = row_words(&rt, key);
    assert_eq!(words.last().map(String::as_str), Some("Question"));
    rest(&mut rt, key, 0.5);
    assert!(card(&rt).iter().any(|text| text == "Which port?"));
}

/// Catches a row that moves its text to the left when its agent was deleted, or that has no icon.
#[test]
fn a_row_without_a_harness_keeps_its_place() {
    let (rt, _rx) = mount("sidebar-running-card-scheduled");
    let left = |key: &str| {
        let elements = rt.elements();
        let title = elements
            .iter()
            .find(|e| e.path.split('/').any(|part| part == key) && e.text.is_some());
        title.expect("title").rect[0]
    };
    assert_eq!(
        left("nav-run-run-2017"),
        left("nav-run-run-usine-nightly-audit")
    );
    let row = node(&rt, "nav-run-run-2017");
    let named = serde_json::to_string(&row).expect("node");
    assert!(!named.contains("Claude"), "it names no harness");
}

/// The words of the open card.
fn card(rt: &Runtime<AppState>) -> Vec<String> {
    row_words(rt, "sidebar-run-card-card")
}

fn rest(rt: &mut Runtime<AppState>, key: &str, seconds: f64) {
    let at = rt.find(key).expect("row");
    rt.pointer_move(at.0, at.1);
    for _ in 0..(seconds * 60.0) as usize {
        rt.frame(1.0 / 60.0);
    }
}

/// Catches a card that opens on the way over the rows, that opens anew for each row, or that stays
/// over the page.
#[test]
fn the_card_follows_the_pointer_from_row_to_row() {
    let (mut rt, _rx) = mount("sidebar-running-runs");
    rest(&mut rt, "nav-run-run-2016", 0.2);
    assert!(card(&rt).is_empty(), "too soon");
    rest(&mut rt, "nav-run-run-2016", 0.3);
    let first = card(&rt);
    assert_eq!(first[1], "Reading apps/rune/src/state/run/actions.rs");
    assert_eq!(first[2..4], ["review-pr", "gpt-5.6-sol high"]);

    rest(&mut rt, "nav-run-run-2017", 0.05);
    assert!(card(&rt)[0].contains("right-click"), "at once");
    rt.pointer_move(900.0, 700.0);
    for _ in 0..30 {
        rt.frame(1.0 / 60.0);
    }
    assert!(rt.find("sidebar-run-card-card").is_none());

    rest(&mut rt, "nav-run-run-2016", 0.5);
    assert!(!card(&rt).is_empty());
    rt.key(KeyEvent::from(Key::Escape));
    refresh(&mut rt);
    assert!(rt.find("sidebar-run-card-card").is_none(), "Escape");
}

/// Catches a selected fill or a row that stops before the edges of the sidebar.
#[test]
fn rows_reach_both_edges_and_the_states_line_up() {
    let (rt, _rx) = mount("sidebar-running-attention");
    let elements = rt.elements();
    let keyed = |key: &str| {
        let found = elements.iter().find(|e| e.key.as_deref() == Some(key));
        found.unwrap_or_else(|| panic!("missing {key}")).rect
    };
    let pane = keyed("sidebar-scroll");
    for key in ["nav-run-run-2017", "nav-run-run-2016"] {
        let row = keyed(key);
        assert_eq!((row[0], row[2]), (pane[0], pane[2]), "{key}");
    }
    assert_eq!(pane[0], 0.0);
}

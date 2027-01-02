use rune::{KeyedWakeKind, Tx};
use usine_rune_core::api::types::NeedView;

use super::*;
use crate::ui::live_clock::{LIVE_CLOCK_WAKE, poll_live_timers};
use crate::ui::tests::open_page;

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

/// Catches a run that has no row once its project is removed, and one that looks like a run of the
/// project above it.
#[test]
fn a_run_of_no_known_project_comes_before_the_first_project() {
    let (rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        // The project's own read outlives it in the cache.
        assert!(state.projects.contains_key("billing"));
        let Some(FactoryOverview::Ready { projects, .. }) = &mut state.overview else {
            panic!("expected a configured instance");
        };
        projects.retain(|project| project.project_id() != "billing");
    });
    for key in ["nav-run-run-27", "nav-run-run-31"] {
        assert!(y(&rt, key) > y(&rt, "nav-new-project"), "{key}");
        assert!(y(&rt, key) < y(&rt, "nav-project-core"), "{key}");
    }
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
    rt.poll = Some(poll_live_timers);
    rt
}

#[test]
fn a_conversation_ages_while_the_window_is_idle() {
    let mut rt = live_sidebar();
    for project in ["core", "billing"] {
        click(&mut rt, &format!("nav-project-{project}"));
    }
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

/// Whether the app wakes the window to move a clock.
fn wakes_for_a_clock(rt: &mut Runtime<AppState>) -> bool {
    let now = rt.clock();
    let mut tx = Tx::at(now);
    poll_live_timers(&mut rt.state, now, &mut tx);
    let mut wakes = tx.requested().keyed_wakes();
    let wake = wakes.find(|wake| wake.key == LIVE_CLOCK_WAKE);
    !matches!(wake.expect("a decision").kind, KeyedWakeKind::Cancel)
}

/// Catches a window that wakes for the time of a run or a conversation that no row shows.
#[test]
fn folded_projects_and_conversations_need_no_clock() {
    let mut rt = live_sidebar();
    assert!(wakes_for_a_clock(&mut rt));
    click(&mut rt, "section-conversations/section-header");
    assert!(wakes_for_a_clock(&mut rt), "the run shows its time");
    click(&mut rt, "nav-project-core");
    assert!(!wakes_for_a_clock(&mut rt));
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
    let named = row.to_string();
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
    assert_eq!(first[2..4], ["review-pr", "gpt-5.6-sol High"]);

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

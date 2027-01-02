use usine_rune_core::api::types::NeedView;

use super::*;
use crate::ui::tests::open_page;

/// What the row `key` shows, from the left.
fn words(rt: &Runtime<AppState>, key: &str) -> Vec<String> {
    let under = |path: &str| path.split('/').any(|part| part == key);
    let shown = rt.elements().into_iter().filter(|e| under(&e.path));
    shown.filter_map(|e| e.text).collect()
}

fn left(rt: &Runtime<AppState>, key: &str) -> f32 {
    let mut elements = rt.elements().into_iter();
    let under = |path: &str| path.split('/').any(|part| part == key);
    let title = elements.find(|e| {
        // The mark of a project has one letter.
        let words = e.text.as_ref().is_some_and(|text| text.len() > 1);
        words && under(&e.path)
    });
    title.unwrap_or_else(|| panic!("no title in {key}")).rect[0]
}

/// Catches a folded project that hides work without a sign of it, and an open one that counts again
/// what its rows show.
#[test]
fn a_folded_project_counts_the_runs_that_it_hides() {
    let (mut rt, _rx) = mount("sidebar-projects-folded");
    assert!(rt.find("nav-run-run-142").is_none());
    assert_eq!(words(&rt, "nav-project-core")[1..], ["Core", "3", "1"]);
    let spoken = &node(&rt, "nav-project-core")["description"];
    assert_eq!(spoken, "3 need attention, 1 running");

    click(&mut rt, "nav-project-core");
    assert!(rt.find("nav-run-run-142").is_some());
    assert_eq!(words(&rt, "nav-project-core")[1..], ["Core"]);
}

/// Catches an open project that says nothing of an entry without a run, which has no row under it.
#[test]
fn an_open_project_shows_its_count_when_an_entry_has_no_row() {
    let (rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let overview = state.overview.as_mut().expect("overview");
        let mut needs = overview.needs_you().to_vec();
        needs.push(NeedView::from_raw(serde_json::json!({
            "_tag": "GitHubAccessNeed",
            "id": "access",
            "projects": ["billing"],
        })));
        overview.set_attention(needs, Vec::new());
    });
    assert_eq!(words(&rt, "nav-project-billing")[1..], ["Billing", "2"]);
    assert_eq!(words(&rt, "nav-project-core")[1..], ["Core"]);
}

/// Catches a sidebar that highlights nothing for the open run once its project is folded.
#[test]
fn a_folded_project_is_highlighted_for_its_open_run() {
    let (mut rt, _rx) = mount("sidebar");
    open_page(
        &mut rt.state,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-142".to_owned(),
        },
    );
    refresh(&mut rt);
    assert_eq!(highlighted(&rt), ["nav-run-run-142"]);
    click(&mut rt, "nav-project-core");
    assert_eq!(highlighted(&rt), ["nav-project-core"]);
}

/// Catches a row that loses width to an indent under its project, its section, or its group.
#[test]
fn every_row_starts_at_the_same_place() {
    let (rt, _rx) = mount("sidebar");
    let project = left(&rt, "nav-project-core");
    for key in [
        "nav-overview",
        "nav-conversation-conv-1",
        "nav-run-run-142",
        "nav-tasks-core",
        "nav-agents",
        "nav-agent-coding-agent",
        "nav-worker-local-worker",
        "nav-plugins",
    ] {
        assert_eq!(left(&rt, key), project, "{key}");
    }
}

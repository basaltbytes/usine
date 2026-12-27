//! The name and the elapsed time of the same work in the menu, the sidebar, and Overview.

use usine_rune_core::api::types::{BoardItemLink, FactoryOverview, TaskIdentityView};

use super::*;

const ISSUE: &str = "Stop losing drafts on a restart";

fn pull_request() -> Value {
    let mut pull_request = item(2034, "Save drafts before the server stops");
    pull_request["kind"] = json!("pr");
    pull_request["state"] = json!("pr-open");
    pull_request
}

/// Tells the app that the pull request belongs to issue 2006.
fn link_to_issue(state: &mut AppState) {
    let mut identity = pull_request();
    identity["repository"] = json!("acme/core");
    identity["items"] = json!([pull_request(), item(2006, ISSUE)]);
    let identity: TaskIdentityView = serde_json::from_value(identity).expect("identity");
    let Some(FactoryOverview::Ready { identities, .. }) = &mut state.overview else {
        panic!("expected a configured instance");
    };
    identities.push(identity);
}

/// A window whose only work is one running run, `minutes` after its start.
fn mount_run(minutes: i64, item_key: &str, item: Option<Value>) -> Runtime<AppState> {
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, []);
        link_to_issue(state);
        let running = &mut state.desk.running[0];
        running.run.item_key = item_key.to_owned();
        running.item =
            item.map(|item| serde_json::from_value::<BoardItemLink>(item).expect("item"));
        let started = chrono::DateTime::parse_from_rfc3339(&running.attempt.started_at);
        let started = started.expect("time").timestamp_millis();
        state.deterministic_now_ms = Some(started + minutes * 60_000 + 59_000);
    });
    rt
}

/// The texts under the element with `key`, in the order that they show.
fn texts(rt: &Runtime<AppState>, key: &str) -> Vec<String> {
    let part = format!("/{key}/");
    let elements = rt.elements().into_iter();
    let below = elements.filter(|el| format!("{}/", el.path).contains(&part));
    below.filter_map(|el| el.text).collect()
}

/// The lines of the menu under `heading`, as the system draws them.
fn group(state: &AppState, heading: &str) -> Vec<String> {
    let now = state.deterministic_now_ms.unwrap_or_default();
    let items = drawn(&tray_items(&menu(state), now));
    let below = items
        .into_iter()
        .skip_while(|(_, label, _)| label != heading);
    let group = below.skip(1).take_while(|(_, _, enabled)| *enabled);
    group.map(|(_, label, _)| label).collect()
}

/// Catches a list that names a run by its pull request while another one names it by its issue,
/// and one that writes the elapsed time in another form.
#[test]
fn a_run_on_a_pull_request_has_the_name_of_its_issue_and_one_time_everywhere() {
    for (minutes, elapsed) in [(0, "now"), (19, "19m"), (125, "2h")] {
        let rt = mount_run(minutes, "acme/core#2034", Some(pull_request()));
        let sidebar = texts(&rt, "nav-run-run-142");
        assert_eq!(sidebar, [&format!("#2006 {ISSUE}"), elapsed]);
        let overview = texts(&rt, "running-run-142");
        assert_eq!(overview[..2], ["#2006", ISSUE]);
        assert_eq!(overview[overview.len() - 2], elapsed, "{overview:?}");
        let line = format!("#2006 {ISSUE} · {elapsed}");
        assert_eq!(group(&rt.state, "Running")[0], line);
    }
}

/// Catches a scheduled run that one of the lists names by its ID or leaves without a name.
#[test]
fn a_run_without_an_item_has_the_name_of_its_loop_everywhere() {
    let rt = mount_run(5, "acme/core", None);
    assert_eq!(texts(&rt, "nav-run-run-142"), ["implement", "5m"]);
    assert_eq!(texts(&rt, "running-run-142")[0], "implement");
    assert_eq!(group(&rt.state, "Running")[0], "implement · 5m");
}

/// Catches an entry that names a pull request while the sidebar names its issue, and an approval
/// whose number isn't the one on the line above it.
#[test]
fn an_entry_about_a_pull_request_has_the_name_of_its_issue() {
    let mut waits = approval(2034, true);
    waits["item"] = pull_request();
    let mut failed = failure(7);
    failed["itemLabel"] = json!("acme/core#2034");
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [waits, failed]);
        link_to_issue(state);
    });
    let name = format!("#2006 {ISSUE}");
    assert_eq!(texts(&rt, "nav-run-run-2034")[0], name);
    assert_eq!(texts(&rt, "nav-run-run-7")[0], name);
    let approve = "Approve #2006".to_owned();
    assert_eq!(group(&rt.state, "Needs attention"), [name.clone(), approve]);
    assert_eq!(group(&rt.state, "Failed"), [name]);
}

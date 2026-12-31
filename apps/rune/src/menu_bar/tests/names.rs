//! The name and the elapsed time of the same work in the menu, the sidebar, and Overview.

use usine_rune_core::api::types::{
    BoardItemLink, BoardLaneView, FactoryOverview, ItemRef, RunStateView, TaskIdentityView,
};

use super::*;

const ISSUE: &str = "Stop losing drafts on a restart";

fn pull_request() -> Value {
    let mut pull_request = item(2034, "Save drafts before the server stops");
    pull_request["kind"] = json!("pr");
    pull_request["state"] = json!("pr-open");
    pull_request
}

fn link(item: Value) -> BoardItemLink {
    serde_json::from_value(item).expect("item")
}

/// Tells the app that the pull request belongs to `issue`, which the task has its key from.
fn link_to(state: &mut AppState, issue: u64) {
    link_to_all(state, &[item(issue, ISSUE)]);
}

/// Tells the app that the pull request belongs to `issues`. The task has its key from the first.
fn link_to_all(state: &mut AppState, issues: &[Value]) {
    let mut identity = issues[0].clone();
    identity["repository"] = json!("acme/core");
    identity["items"] = json!([&[pull_request()], issues].concat());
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
        link_to(state, 2006);
        let running = &mut state.desk.running[0];
        running.run.item_key = item_key.to_owned();
        running.item = item.map(link);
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
    for (minutes, elapsed) in [(0, "59s"), (19, "19m"), (125, "2h 5m")] {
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

/// Catches a list that names a run by the label of its pull request, which comes with the run when the
/// server has no link to the pull request, while the navigation knows its issue.
#[test]
fn a_run_on_a_pull_request_without_a_link_has_the_name_of_its_issue_everywhere() {
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, []);
        link_to(state, 2006);
        let running = &mut state.desk.running[0];
        running.run.item_key = "acme/core#2034".to_owned();
        running.item = None;
        running.source = Some(ItemRef {
            key: "acme/core#2034".to_owned(),
            source: "github".to_owned(),
            stream: "github.pr".to_owned(),
            label: "acme/core#2034".to_owned(),
            url: Some("https://github.com/acme/core/pull/2034".to_owned()),
        });
    });
    let name = format!("#2006 {ISSUE}");
    assert_eq!(texts(&rt, "nav-run-run-142")[0], name);
    assert_eq!(texts(&rt, "running-run-142")[..2], ["#2006", ISSUE]);
    let line = &group(&rt.state, "Running")[0];
    assert_eq!(line.split_once(" · ").expect("elapsed time").0, name);
}

/// Catches a scheduled run that one of the lists names by its ID or leaves without a name.
#[test]
fn a_run_without_an_item_has_the_name_of_its_loop_everywhere() {
    let rt = mount_run(5, "acme/core", None);
    assert_eq!(texts(&rt, "nav-run-run-142"), ["implement", "5m"]);
    assert_eq!(texts(&rt, "running-run-142")[0], "implement");
    assert_eq!(group(&rt.state, "Running")[0], "implement · 5m");
}

/// Catches two runs of one loop on a plugin's items that a list names only by their loop, and a
/// scheduled run or a failed one that loses its name beside them.
#[test]
fn a_run_on_a_plugins_item_has_the_name_of_the_item_everywhere() {
    let (rt, _sent) = mount_scene("overview-running-plugin-item", (1360.0, 860.0), |_| {});
    let running = group(&rt.state, "Running");
    for (index, id, name, line) in [
        (
            0,
            "run-triage-1",
            "CORE-M Error: write conflict",
            "CORE-M Error: write conflict",
        ),
        (
            1,
            "run-triage-2",
            "CORE-N Error: request timed out while the import reads its first page",
            // The menu cuts a long name.
            "CORE-N Error: request timed out while the import reads…",
        ),
        (3, "run-nightly", "nightly-audit", "nightly-audit"),
    ] {
        assert_eq!(texts(&rt, &format!("nav-run-{id}"))[0], name);
        assert_eq!(texts(&rt, &format!("running-{id}"))[0], name);
        let (label, _elapsed) = running[index].split_once(" · ").expect("elapsed time");
        assert_eq!(label, line);
    }
    let failed = "CORE-P Error: the upload has no file";
    assert_eq!(texts(&rt, "nav-run-run-triage-3")[0], failed);
    assert_eq!(group(&rt.state, "Failed"), [failed]);
}

/// Catches a running run that loses the name of its item, or gets the name of another run's, while it
/// waits for background work, because the entry about the wait doesn't have the name.
#[test]
fn a_run_that_waits_for_background_work_keeps_the_name_of_a_plugins_item() {
    let (rt, _sent) = mount_scene("overview-running-plugin-item", (1360.0, 860.0), |state| {
        let wait = json!({
            "_tag": "BackgroundWaitNeed", "id": "wait", "runId": "run-triage-2",
            "repository": "acme/core", "loop": "core/triage",
            "itemKey": state.desk.running[1].run.item_key,
        });
        set_needs(state, [wait]);
    });
    let name = "CORE-N Error: request timed out while the import reads its first page";
    assert_eq!(texts(&rt, "nav-run-run-triage-2"), [name, "Waiting"]);
    let line = "CORE-N Error: request timed out while the import reads its…";
    assert_eq!(group(&rt.state, "Needs attention"), [line]);
}

/// Catches an entry that names a pull request while the sidebar names its issue, and an approval
/// whose number isn't the one on the line above it.
#[test]
fn an_entry_about_a_pull_request_has_the_name_of_its_issue() {
    let mut waits = approval(2034, true);
    waits["item"] = pull_request();
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [waits, failure(7)]);
        link_to(state, 2006);
        // The entry of a failed run has no item, so only its run tells which one it is about.
        let failed = &mut state.desk.last_outcomes[0];
        failed.run.id = "run-7".to_owned();
        failed.run.state = RunStateView::from("Failed");
        failed.run.item_key = "acme/core#2034".to_owned();
        failed.item = Some(link(pull_request()));
    });
    let name = format!("#2006 {ISSUE}");
    assert_eq!(texts(&rt, "nav-run-run-2034")[0], name);
    assert_eq!(texts(&rt, "nav-run-run-7")[0], name);
    let approve = "Approve #2006".to_owned();
    assert_eq!(group(&rt.state, "Needs attention"), [name.clone(), approve]);
    assert_eq!(group(&rt.state, "Failed"), [name]);
}

/// Catches a review whose issue only the members of its task tell, in the navigation or on a board,
/// and a pull request that comes before its issue because it has a lower number.
#[test]
fn a_review_has_the_name_of_the_issue_that_its_task_started_from() {
    let review = || {
        let (mut state, sent) = state_with([]);
        let running = &mut state.desk.running[0];
        running.run.loop_name = "core/review".to_owned();
        running.run.item_key = "acme/core#2034".to_owned();
        running.item = Some(link(pull_request()));
        (state, sent)
    };
    for issue in [2006, 2099] {
        let (mut state, _sent) = review();
        link_to(&mut state, issue);
        assert_eq!(lines(&state)[1], format!("#{issue} {ISSUE}"));

        let (mut state, _sent) = review();
        let project = state.projects.get_mut("core").expect("project");
        let lanes = project.board.lanes.iter_mut();
        let mut cards = lanes.flat_map(|lane| match lane {
            BoardLaneView::WritableBoardLane { items, .. }
            | BoardLaneView::ReadOnlyBoardLane { items, .. } => items,
        });
        let card = cards.next().expect("card");
        card.item_key = format!("acme/core#{issue}");
        card.items = vec![link(pull_request()), link(item(issue, ISSUE))];
        assert_eq!(lines(&state)[1], format!("#{issue} {ISSUE}"), "on a board");
    }
}

/// Catches a run on a later issue of a task that has the name of that issue, because the title that
/// comes with the run is taken for a newer title of the issue that the task started from.
#[test]
fn a_run_on_a_later_issue_has_the_name_of_the_issue_that_its_task_started_from() {
    let later = item(2099, "Save drafts on a schedule");
    let (mut state, _sent) = state_with([]);
    link_to_all(&mut state, &[item(2006, ISSUE), later.clone()]);
    let running = &mut state.desk.running[0];
    running.run.item_key = "acme/core#2099".to_owned();
    running.item = Some(link(later));
    assert_eq!(lines(&state)[1], format!("#2006 {ISSUE}"));
}

/// Catches a menu that keeps the old title of an issue while the window is hidden. The app then
/// reads the running runs again, but not the navigation or the boards.
#[test]
fn a_new_title_shows_in_the_menu_while_the_window_is_hidden() {
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, []);
        link_to(state, 2006);
        let running = &mut state.desk.running[0];
        running.run.item_key = "acme/core#2006".to_owned();
        running.item = Some(link(item(2006, ISSUE)));
        state.assume_menu_bar(Some(true));
    });
    let shows = |rt: &Runtime<AppState>, title: &str| {
        let line = format!("#2006 {title} · ");
        let mut items = published(&rt.state).into_iter();
        items.any(|(_, label, _)| label.starts_with(&line))
    };
    assert!(shows(&rt, ISSUE));
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    let mut desk = rt.state.desk.clone();
    desk.running[0].item = Some(link(item(2006, "Keep drafts")));
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
    assert!(shows(&rt, "Keep drafts"), "{:?}", published(&rt.state));
}

/// Catches a line that names an issue without its repository while another one has the same number,
/// and a repository in front of a loop that has no number.
#[test]
fn the_repository_comes_before_a_number_only_when_the_instance_has_several() {
    let (mut state, _sent) = state_with([approval(9, true)]);
    assert_eq!(lines(&state)[1], "#9 Fix the login redirect");
    link_to(&mut state, 2006);
    let project = state.projects.get_mut("core").expect("project");
    project.repositories.push("acme/docs".to_owned());
    assert_eq!(lines(&state)[1], "acme/core#9 Fix the login redirect");

    set_needs(&mut state, []);
    let issue = format!("acme/core#2006 {ISSUE}");
    for (item_key, item, line) in [
        ("acme/core#2034", Some(pull_request()), issue.as_str()),
        ("acme/core", None, "review"),
        ("acme/core#6789", None, "acme/core#6789 review"),
    ] {
        let running = &mut state.desk.running[0];
        running.run.loop_name = "core/review".to_owned();
        running.run.item_key = item_key.to_owned();
        running.item = item.map(link);
        assert_eq!(lines(&state)[1], line);
    }
}

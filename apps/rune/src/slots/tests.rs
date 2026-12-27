use std::time::Duration;

use rune::{KeyedWakeKind, Runtime, Tx};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::FactoryOverview;
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::config::OperatorConfig;

use super::{Entry, StatusItem};
use crate::commands::ids;
use crate::registry::Owner;
use crate::state::{AppState, Route};
use crate::ui::live_clock::{LIVE_CLOCK_WAKE, poll_live_timers};
use crate::ui::tests::open_page;
use crate::ui::tests_layout::mount_scene;

type Mounted = (Runtime<AppState>, UnboundedReceiver<AppCommand>);

fn mount(scene: &str) -> Mounted {
    mount_scene(scene, (1360.0, 1400.0), |_| {})
}

fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// Reads `layout` from `config.json`, as the start of the app and `config.reload` do.
fn arrange(rt: &mut Runtime<AppState>, layout: Value) {
    let config = OperatorConfig {
        layout,
        ..Default::default()
    };
    rt.update(|state, tx| {
        state.desktop_plugins.settle();
        state.apply_backend_event(BackendEvent::OperatorConfigLoaded(Ok(config)), tx);
    });
    refresh(rt);
}

/// The status bar's items from left to right.
fn status_bar(rt: &Runtime<AppState>) -> Vec<String> {
    let items = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut items: Vec<(f32, String)> = items
        .filter_map(|e| Some((e.rect[0], e.key?.strip_prefix("status-")?.to_owned())))
        .filter(|(_, id)| id != "bar")
        .collect();
    items.sort_by(|a, b| a.0.total_cmp(&b.0));
    items.into_iter().map(|(_, id)| id).collect()
}

/// The labels of the inspector's headings from top to bottom.
fn headings(rt: &Runtime<AppState>) -> Vec<String> {
    let texts = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut texts: Vec<(f32, String)> = texts
        .filter(|e| e.path.contains("inspector-content") && e.role == "heading")
        .filter_map(|e| Some((e.rect[1], e.text?)))
        .collect();
    texts.sort_by(|a, b| a.0.total_cmp(&b.0));
    texts.into_iter().map(|(_, text)| text).collect()
}

const DEFAULT: [&str; 5] = ["connection", "running", "needs-you", "slots", "usage"];

/// Catches a layout that only orders or only hides, and one that stays after the operator
/// deletes it from the file.
#[test]
fn a_layout_orders_the_status_bar_and_hides_what_it_leaves_out() {
    let (mut rt, _rx) = mount("sidebar");
    assert_eq!(status_bar(&rt), DEFAULT);
    arrange(&mut rt, json!({ "status_bar": ["slots", "connection"] }));
    assert_eq!(status_bar(&rt), ["slots", "connection"]);
    assert_eq!(rt.state.toast_count(), 0);
    arrange(&mut rt, Value::Null);
    assert_eq!(status_bar(&rt), DEFAULT);
}

/// Catches a slot name that the config doesn't reach, and a page that ignores its slot.
#[test]
fn the_sidebar_overview_and_inspectors_follow_their_own_lists() {
    let layout = json!({
        "sidebar": ["projects", "overview"],
        "overview": ["recent-runs", "needs-attention"],
        "inspector.agent": ["history", "execution"],
        "inspector.worker": ["history", "logins"],
    });
    let (mut rt, _rx) = mount("sidebar");
    arrange(&mut rt, layout.clone());
    let y = |key: &str| rt.find(key).unwrap_or_else(|| panic!("missing {key}")).1;
    assert!(y("section-projects") < y("nav-overview"));
    assert!(y("section-recent-runs") < y("section-attention"));
    for hidden in ["section-conversations", "nav-agents", "section-statistics"] {
        assert!(rt.find(hidden).is_none(), "{hidden}");
    }

    let (mut agent, _rx) = mount("agent-detail");
    arrange(&mut agent, layout.clone());
    assert_eq!(headings(&agent), ["History", "Model & execution"]);
    let (mut worker, _rx) = mount("worker-detail");
    arrange(&mut worker, layout);
    assert_eq!(
        headings(&worker).first().map(String::as_str),
        Some("History")
    );
}

/// Catches a typo that drops the whole layout, or that goes unreported.
#[test]
fn a_bad_part_is_named_in_one_notice_and_the_rest_applies() {
    let (mut rt, _rx) = mount("sidebar");
    let layout = json!({
        "status_bar": ["slots", "conection", "running", "slots", 3],
        "side_bar": ["overview"],
        "overview": "running",
    });
    arrange(&mut rt, layout);
    assert_eq!(status_bar(&rt), ["slots", "running"]);
    assert!(rt.find("section-attention").is_some());
    assert_eq!(rt.state.toast_count(), 1);
    for part in [
        "status_bar \"conection\" (no such entry)",
        "status_bar \"slots\" (listed twice)",
        "status_bar[4], a number (not an entry ID)",
        "\"side_bar\" (no such slot)",
        "\"overview\" (not a list)",
    ] {
        assert!(rt.state.has_error_toast(part), "{part}");
    }
}

/// Catches a toast that shows a secret written in the wrong place of the file.
#[test]
fn a_text_that_is_not_an_id_is_never_quoted() {
    let (mut rt, _rx) = mount("sidebar");
    let secret = "https://me:s3cret@h.example";
    let layout = json!({
        "status_bar": ["running", { "token": "s3cret" }],
        "sidebar": ["overview", secret, secret],
        secret: [],
    });
    arrange(&mut rt, layout);
    assert!(!rt.state.has_error_toast("s3cret"));
    for named in [
        "status_bar[1], an object (not an entry ID)",
        "sidebar[2], a string (listed twice)",
        "layout[2], a string (no such slot)",
        "sidebar, a string (not an entry ID)",
    ] {
        assert!(rt.state.has_error_toast(named), "{named}");
    }
}

/// Catches a layout that shows a member what only admins or the full set of pages can open.
#[test]
fn a_listed_entry_stays_hidden_from_a_user_who_cannot_see_it() {
    let layout = json!({
        "status_bar": ["slots", "running"],
        "sidebar": ["instance", "conversations", "overview"],
        "overview": ["statistics", "running"],
    });
    let (mut rt, _rx) = mount("sidebar");
    if let Some(FactoryOverview::Ready { web_pages, .. }) = rt.state.overview.as_mut() {
        *web_pages = "essential".to_owned();
    }
    arrange(&mut rt, layout);
    assert_eq!(status_bar(&rt), ["running"]);
    assert!(rt.find("nav-overview").is_some());
    for hidden in ["section-instance", "section-statistics"] {
        assert!(rt.find(hidden).is_none(), "{hidden}");
    }
}

/// Catches a registry that is fixed at startup: a script adds its entries later, after the
/// operator already placed one.
#[test]
fn an_entry_registered_later_takes_its_place_runs_its_command_and_leaves_again() {
    let (mut rt, _rx) = mount("sidebar");
    arrange(&mut rt, json!({ "status_bar": ["acme.builds", "running"] }));
    assert_eq!(status_bar(&rt), ["running"]);

    let builds = |_: &AppState| StatusItem::new("3 builds").on_press(ids::NAV_PLUGINS);
    let entry = Entry::new("acme.builds", builds);
    rt.state.slots.status_bar.register(entry);
    refresh(&mut rt);
    assert_eq!(status_bar(&rt), ["acme.builds", "running"]);
    rt.click("status-acme.builds");
    assert_eq!(rt.state.route, Route::Plugins);

    rt.state
        .slots
        .status_bar
        .unregister(&Owner::App, "acme.builds");
    refresh(&mut rt);
    assert_eq!(status_bar(&rt), ["running"]);
}

/// Catches a sidebar that highlights nothing for the open run once Running is hidden.
#[test]
fn the_project_of_the_open_run_is_highlighted_when_the_layout_hides_running() {
    let (mut rt, _rx) = mount("sidebar");
    open_page(
        &mut rt.state,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-142".to_owned(),
        },
    );
    refresh(&mut rt);
    let selected = |rt: &Runtime<AppState>| {
        let rows = rt.elements().into_iter().filter(|e| e.item_selected);
        let keys = rows.filter_map(|e| e.key);
        keys.filter(|key| key.starts_with("nav-"))
            .collect::<Vec<_>>()
    };
    assert_eq!(selected(&rt), ["nav-run-run-142"]);
    arrange(&mut rt, json!({ "sidebar": ["projects"] }));
    assert_eq!(selected(&rt), ["nav-project-core"]);
}

/// Catches an entry of the app that is gone until a restart once a script that replaced it
/// unloads, or that comes back in another place.
#[test]
fn an_entry_that_a_script_replaced_comes_back_in_its_place() {
    let (mut rt, _rx) = mount("sidebar");
    let acme = Owner::Script("acme".to_owned());
    let entry = Entry::new("running", |_: &AppState| StatusItem::new("Acme")).at(1);
    rt.state.slots.status_bar.register_for(acme.clone(), entry);
    refresh(&mut rt);
    assert_eq!(
        status_bar(&rt),
        ["running", "connection", "needs-you", "slots", "usage"]
    );
    rt.state.remove_owner(&acme);
    refresh(&mut rt);
    assert_eq!(status_bar(&rt), DEFAULT);
}

/// Catches a list that hides the entries which a later version or a script adds, although the
/// operator asked for all the others.
#[test]
fn three_dots_in_a_list_stand_for_every_entry_it_does_not_name() {
    let (mut rt, _rx) = mount("sidebar");
    arrange(
        &mut rt,
        json!({ "status_bar": ["slots", "...", "connection"] }),
    );
    let entry = Entry::new("acme.builds", |_: &AppState| StatusItem::new("3 builds"));
    rt.state.slots.status_bar.register(entry);
    refresh(&mut rt);
    let all = [
        "slots",
        "running",
        "needs-you",
        "usage",
        "acme.builds",
        "connection",
    ];
    assert_eq!(status_bar(&rt), all);
    assert_eq!(rt.state.toast_count(), 0);

    arrange(&mut rt, json!({ "status_bar": ["slots", "connection"] }));
    assert_eq!(status_bar(&rt), ["slots", "connection"]);
}

/// How long the app sleeps before it moves its clocks, or `None` when it has none to move.
fn clock_wake(rt: &mut Runtime<AppState>) -> Option<Duration> {
    refresh(rt);
    // The fixed time of a scene stops the clocks. They run only in the poll below, because a poll
    // and a view before it hide a wake that comes too early.
    let fixed = rt.state.deterministic_now_ms.take();
    let mut tx = Tx::at(1.0);
    poll_live_timers(&mut rt.state, 1.0, &mut tx);
    rt.state.deterministic_now_ms = fixed;
    let wake = tx
        .requested()
        .keyed_wakes()
        .find(|w| w.key == LIVE_CLOCK_WAKE);
    match wake.expect("a decision about the clocks").kind {
        KeyedWakeKind::After(sleep) => Some(sleep),
        KeyedWakeKind::Cancel => None,
        other => panic!("{other:?}"),
    }
}

/// Catches a section that the operator left out and that still wakes the app, or still asks
/// the server for its numbers on each visit, and running runs that wake the app each second
/// although no clock of theirs shows seconds.
#[test]
fn a_hidden_overview_section_costs_no_timer_and_no_request() {
    let (mut rt, mut rx) = mount("overview-stats");
    rt.state.sidebar.set_open(false);
    rt.state.desk.polls.clear();
    let every = |secs| Some(Duration::from_secs(secs));
    let mut asked = || {
        let sent = std::iter::from_fn(|| rx.try_recv().ok());
        let asks = sent.filter(|cmd| matches!(cmd, AppCommand::LoadStatistics { .. }));
        asks.count() > 0
    };
    let mut visit = |rt: &mut Runtime<AppState>, sections: Value| {
        arrange(rt, json!({ "overview": sections }));
        open_page(&mut rt.state, Route::Conversations);
        asked();
        open_page(&mut rt.state, Route::Overview);
        asked()
    };
    assert!(visit(&mut rt, json!(["statistics", "running"])));
    assert_eq!(clock_wake(&mut rt), every(15));
    assert!(!visit(&mut rt, json!(["recent-runs"])));
    assert_eq!(clock_wake(&mut rt), every(15));
    assert!(!visit(&mut rt, json!(["stalled"])));
    assert_eq!(clock_wake(&mut rt), None);

    rt.state.statistics = Default::default();
    arrange(&mut rt, json!({ "overview": ["statistics"] }));
    assert!(asked(), "listed again");
}

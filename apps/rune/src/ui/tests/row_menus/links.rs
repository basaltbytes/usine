//! What the entries of a menu put on the clipboard.

use usine_rune_core::api::types::AuthInfoView;

use super::*;
use crate::ui::components::{InAppPage, resolve_in_app_route};

const SERVER: &str = "http://127.0.0.1:4400";

/// Picks `entry` in the menu of `row`. Returns what is on the clipboard then.
fn copied(rt: &mut Runtime<AppState>, row: &str, entry: &str) -> Option<String> {
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    right_click(rt, row);
    click(rt, entry);
    clipboard.text().map(|text| text.to_string())
}

fn on_server(state: &mut AppState) {
    state.server.url = Some(SERVER.to_owned());
    state.row_menu = None;
}

/// Catches a copied link that opens another page than its task, or none.
#[test]
fn the_copied_link_of_a_task_opens_that_task() {
    let (mut rt, _sent) = mount("tasks", on_server);
    let copied = copied(&mut rt, THIRD, "copy-link").expect("a link");
    let projects: Vec<_> = rt.state.projects.values().cloned().collect();
    let route = resolve_in_app_route(&copied, Some(SERVER), &projects);
    let task = Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number: 135,
    };
    assert_eq!(route, Some(InAppPage::Route(task)), "{copied:?}");
    let texts: Vec<_> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(texts.iter().any(|text| text == "Link copied"), "{texts:?}");
}

/// Catches a row or a chip whose entry copies the address, the number, or the ID of another item, and
/// a run that loses the project under which the sidebar lists it.
#[test]
fn an_entry_copies_what_its_row_stands_for() {
    let page = |path: &str| format!("{SERVER}{path}");
    for (scene, row, entry, text) in [
        ("tasks", THIRD, "copy-number", "#135".to_owned()),
        (
            "overview-running-menu",
            "running-run-142",
            "copy-run-id",
            "run-142".to_owned(),
        ),
        (
            "overview-running-menu",
            "running-run-142",
            "copy-link",
            page("/projects/core/runs/run-142"),
        ),
        // The app knows this run only from its entry in Needs attention.
        (
            "sidebar-instance-folded",
            "nav-run-run-27",
            "copy-link",
            page("/projects/billing/runs/run-27"),
        ),
        (
            "sidebar-instance-folded",
            "nav-run-run-31",
            "copy-link",
            page("/projects/billing/runs/run-31"),
        ),
        (
            "sidebar-instance-folded",
            "nav-loops-core",
            "copy-link",
            page("/projects/core/loops"),
        ),
        (
            "sidebar",
            "nav-conversation-conv-3",
            "copy-link",
            page("/?conversation=conv-3"),
        ),
        (
            "conversations-chip-menu",
            "ref-task-page-reply-turn-1-b0-142-4",
            "copy-link",
            page("/projects/core/tasks/142?repository=acme%2Fcore"),
        ),
    ] {
        let (mut rt, _sent) = mount(scene, on_server);
        let copied = copied(&mut rt, row, entry);
        assert_eq!(copied, Some(text), "{scene}: {row}");
    }
}

/// Catches **Copy link** for a run whose page has no address, because its project isn't known.
#[test]
fn a_run_of_no_known_project_has_no_copy_link() {
    let (mut rt, _sent) = mount("overview-running-menu", |state| {
        on_server(state);
        let run = &mut state.desk.running[0].run;
        run.id = "run-9".to_owned();
        run.loop_name = "gone/implement".to_owned();
        run.repository = "gone/app".to_owned();
    });
    right_click(&mut rt, "running-run-9");
    assert!(rt.find("copy-run-id").is_some());
    assert!(rt.find("copy-link").is_none());
}

/// Catches a link to a server that runs without a web UI, and a menu that has no link while the app
/// doesn't know yet, or that has one to the server in place of its web UI.
#[test]
fn copy_link_needs_a_web_ui() {
    let info = |ui_url: Option<&str>| AuthInfoView {
        github: false,
        ui_url: ui_url.map(str::to_owned),
    };
    for (scene, row) in [("tasks", THIRD), ("sidebar", "nav-conversation-conv-3")] {
        for (info, origin) in [
            (None, Some(SERVER)),
            (Some(info(None)), None),
            (
                Some(info(Some("https://usine.acme.dev"))),
                Some("https://usine.acme.dev"),
            ),
        ] {
            let (mut rt, _sent) = mount(scene, |state| {
                on_server(state);
                state.auth_info = None;
            });
            if let Some(info) = info {
                apply(&mut rt, BackendEvent::AuthInfoLoaded(info));
            }
            let Some(origin) = origin else {
                right_click(&mut rt, row);
                assert!(rt.find("open").is_some(), "{scene}");
                assert!(rt.find("copy-link").is_none(), "{scene}");
                continue;
            };
            let copied = copied(&mut rt, row, "copy-link").expect("a link");
            assert!(copied.starts_with(&format!("{origin}/")), "{copied}");
        }
    }
}

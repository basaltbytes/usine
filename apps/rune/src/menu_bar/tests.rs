mod dialogs;
mod late_reads;
mod same_run;

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use rune::{
    App, AppSpec, CloseResponse, QuitReason, QuitResponse, Runtime, Shell, TrayEvent, TrayItem,
};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{Message, NeedView};
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind, ServerPhase};
use usine_rune_core::config::{OperatorConfig, Presence, PresenceChange};

use super::icon::{name, numbered};
use super::model::{menu, tray_items};
use super::window::Window;
use super::{MenuLine, System};
use crate::commands::ids;
use crate::state::login_item::Question;
use crate::state::{AppState, Route, scenes};
use crate::ui::tests_layout::{accessibility_node, mount_scene};

type Sent = UnboundedReceiver<AppCommand>;

fn approval(number: u64, allowed: bool) -> Value {
    json!({
        "_tag": "ApprovalNeed", "id": format!("need-{number}"), "runId": format!("run-{number}"),
        "repository": "acme/core", "loop": "core/implement",
        "can": { "approve": { "allowed": allowed } },
        "item": item(number, "Fix the login redirect"),
        "notice": {
            "title": "Approval required", "severity": "warning", "message": "",
            "actions": [{
                "_tag": "Operation", "label": "Approve", "operation": "usine.approve",
                "parameters": { "runId": format!("run-{number}") }, "can": { "allowed": allowed },
            }],
        },
    })
}

fn item(number: u64, title: &str) -> Value {
    json!({
        "itemKey": format!("acme/core#{number}"), "kind": "issue", "number": number,
        "title": title, "state": "issue-open",
        "url": format!("https://github.com/acme/core/issues/{number}"),
    })
}

fn budget() -> Value {
    json!({
        "_tag": "CycleBudgetNeed", "id": "budget", "repository": "acme/core",
        "itemLabel": "acme/core#139",
    })
}

fn failure(number: u64) -> Value {
    json!({
        "_tag": "RunFailureNeed", "id": format!("failed-{number}"),
        "runId": format!("run-{number}"), "repository": "acme/core", "loop": "core/implement",
    })
}

fn set_needs(state: &mut AppState, needs: impl IntoIterator<Item = Value>) {
    let needs = needs.into_iter().map(NeedView::from_raw).collect();
    let overview = state.overview.as_mut().expect("overview");
    overview.set_attention(needs, Vec::new());
}

/// An instance that the app follows, with one running run and these entries.
fn state_with(needs: impl IntoIterator<Item = Value>) -> (AppState, Sent) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-menu-bar-test"), Some(tx));
    let (_, setup) = scenes()
        .iter()
        .find(|(name, _)| *name == "overview")
        .expect("scene");
    setup(&mut state);
    set_needs(&mut state, needs);
    (state, rx)
}

/// The menu in one column, with a mark before each line that can't be picked.
fn lines(state: &AppState) -> Vec<String> {
    let line = |line: MenuLine| match line {
        MenuLine::Heading(text) => format!("# {text}"),
        MenuLine::Note(text) => format!("- {text}"),
        MenuLine::Item { label, enabled, .. } if enabled => label,
        MenuLine::Item { label, .. } => format!("({label})"),
        MenuLine::Separator => "---".to_owned(),
    };
    menu(state).into_iter().map(line).collect()
}

const LAST: [&str; 4] = ["---", "Open usine", "Settings…", "Quit usine"];

/// An item as the system gets it: its ID, its text, and whether it can be picked.
fn drawn(items: &[TrayItem]) -> Vec<(String, String, bool)> {
    let action = |item: &TrayItem| match item {
        TrayItem::Action { id, label, enabled } => Some((id.clone(), label.clone(), *enabled)),
        _ => None,
    };
    let item = |item: &TrayItem| match item {
        TrayItem::KeyEquivalent { item, .. } => action(item),
        item => action(item),
    };
    items.iter().filter_map(item).collect()
}

fn labels(items: &[TrayItem]) -> Vec<String> {
    drawn(items)
        .into_iter()
        .map(|(_, label, _)| label)
        .collect()
}

/// Stands in for the window, and keeps what the app asks of it.
#[derive(Clone, Default)]
struct Requests(Rc<RefCell<Vec<String>>>);

impl Requests {
    fn attach(state: &mut AppState) -> Self {
        let requests = Self::default();
        state.menu_bar.window = Some(Box::new(requests.clone()));
        requests
    }

    fn take(&self) -> Vec<String> {
        self.0.take()
    }

    fn push(&self, request: &str) {
        self.0.borrow_mut().push(request.to_owned());
    }
}

impl Window for Requests {
    fn open(&self) {
        self.push("open");
    }

    fn activate(&self, token: &str) {
        self.push(&format!("activate {token}"));
    }

    fn hide(&self) {
        self.push("hide");
    }
}

/// The items of the menu that the system got last. See [`drawn`].
fn published(state: &AppState) -> Vec<(String, String, bool)> {
    let look = state.menu_bar.icon.as_ref().expect("icon").look();
    drawn(&tray_items(&look.lines, 0))
}

/// The item that approves the run of issue `number`, below the line of its entry.
fn approve_item(state: &AppState, number: u64) -> (String, String, bool) {
    let mut items = published(state).into_iter();
    let entry = format!("#{number} ");
    let found = items.find(|(_, label, _)| label.starts_with(&entry));
    found.and_then(|_| items.next()).expect("entry")
}

/// The run that `command` approves. The buttons of an entry and of a stalled item call the
/// operation that the server declares, and all other places send the action on the run.
fn approved_run(command: &AppCommand) -> Option<String> {
    match command {
        AppCommand::RunAction {
            run_id,
            action: RunActionKind::Approve,
        } => Some(run_id.clone()),
        AppCommand::CallOperation {
            operation,
            parameters,
            ..
        } if operation == "usine.approve" => parameters["runId"].as_str().map(str::to_owned),
        _ => None,
    }
}

fn approvals(sent: &mut Sent) -> Vec<String> {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    sent.filter_map(|command| approved_run(&command)).collect()
}

/// The one approval that was sent, of `run`.
fn sent_approval(sent: &mut Sent, run: &str) -> AppCommand {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let mut sent: Vec<_> = sent.filter(|c| approved_run(c).is_some()).collect();
    assert_eq!(sent.len(), 1, "{sent:?}");
    let command = sent.remove(0);
    assert_eq!(approved_run(&command).as_deref(), Some(run));
    command
}

/// The answer to an approval. `error` tells why the server refused it.
fn answered(approval: &AppCommand, error: Option<&str>) -> BackendEvent {
    let error = error.map(str::to_owned);
    match approval {
        AppCommand::CallOperation {
            request_id,
            operation,
            label,
            ..
        } => BackendEvent::OperationResult {
            request_id: *request_id,
            operation: operation.clone(),
            label: label.clone(),
            result: error.map_or_else(|| Ok(Message::default()), Err),
        },
        approval => BackendEvent::RunActionFinished {
            run_id: approved_run(approval).expect("approval"),
            label: "Approve".to_owned(),
            error,
        },
    }
}

/// Catches a wrong order, a heading over nothing, and actions that a full menu loses.
#[test]
fn approvals_come_first_each_with_its_button_and_empty_groups_leave_no_heading() {
    let (mut state, _sent) =
        state_with([budget(), failure(7), approval(9, true), approval(12, true)]);
    let title = "#142 Stream SSE delta updates directly into active transcript";
    let mut expected = vec![
        "# Needs attention",
        "#9 Fix the login redirect",
        "Approve #9",
        "#12 Fix the login redirect",
        "Approve #12",
        "Cycle budget reached on acme/core#139",
        "---",
        "# Failed",
        "Run failed in core/implement",
        "---",
        "# Running",
        title,
    ];
    expected.extend(LAST);
    assert_eq!(lines(&state), expected);

    state.desk.running.clear();
    set_needs(&mut state, [failure(7)]);
    let mut expected = vec!["# Failed", "Run failed in core/implement"];
    expected.extend(LAST);
    assert_eq!(lines(&state), expected);
}

/// Catches a menu that says nothing runs before the instance answered, or while the operator's
/// layout hides a group that isn't empty.
#[test]
fn nothing_running_shows_only_when_the_instance_said_so() {
    let (mut state, _sent) = state_with([]);
    state.desk.running.clear();
    assert_eq!(lines(&state), LAST[1..]);

    let mut tx = rune::Tx::at(1.0);
    let desk = state.desk.clone();
    state.apply_backend_event(BackendEvent::DeskLoaded(desk), &mut tx);
    assert_eq!(lines(&state), LAST[1..]);
    let attention = BackendEvent::AttentionLoaded {
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
    };
    state.apply_backend_event(attention, &mut tx);
    assert_eq!(lines(&state)[0], "- Nothing running");
    assert_eq!(lines(&state)[1..], LAST);

    set_needs(&mut state, [failure(7)]);
    let layout = json!({ "menu_bar": ["running"] });
    assert!(state.slots.set_layout(&layout).is_empty());
    assert_eq!(lines(&state), LAST[1..]);
}

/// Catches a failure that nobody sees, and one that stays after the next try or for a gone entry.
#[test]
fn an_approval_reads_as_pending_and_a_refusal_shows_its_reason_until_the_next_try() {
    let (mut state, mut sent) = state_with([approval(9, true)]);
    let shown = |state: &AppState| lines(state)[2..4].to_vec();
    let mut tx = rune::Tx::at(1.0);
    let finished = |error: Option<&str>| BackendEvent::RunActionFinished {
        run_id: "run-9".to_owned(),
        label: "Approve".to_owned(),
        error: error.map(str::to_owned),
    };

    assert!(state.approve_need("need-9"));
    assert_eq!(shown(&state)[0], "(Approving…)");
    state.apply_backend_event(finished(Some("The branch is gone")), &mut tx);
    let refused = ["- Couldn't approve: The branch is gone", "Approve #9"];
    assert_eq!(shown(&state), refused);
    assert!(state.has_error_toast("The branch is gone"));

    assert!(state.approve_need("need-9"));
    assert_eq!(shown(&state)[0], "(Approving…)");
    assert_eq!(approvals(&mut sent), ["run-9", "run-9"]);
    state.apply_backend_event(finished(Some("The branch is gone")), &mut tx);
    let gone = BackendEvent::AttentionLoaded {
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
    };
    state.apply_backend_event(gone, &mut tx);
    assert_eq!(state.approval_refusal("need-9"), None);

    // The app can't reach its own backend.
    set_needs(&mut state, [approval(9, true)]);
    drop(sent);
    assert!(!state.approve_need("need-9"));
    let refused = [
        "- Couldn't approve: The desktop app is disconnected.",
        "Approve #9",
    ];
    assert_eq!(shown(&state), refused);
}

/// Catches a menu that skips the permissions of the member, or the refusal in the notice of an
/// entry that its button in the window respects.
#[test]
fn a_member_who_cannot_approve_gets_a_disabled_line() {
    let mut in_notice = approval(12, true);
    in_notice["notice"] = json!({
        "title": "Approval required", "severity": "warning", "message": "",
        "actions": [{
            "_tag": "Operation", "label": "Approve", "operation": "usine.approve",
            "parameters": {}, "can": { "allowed": false },
        }],
    });
    let (mut state, mut sent) = state_with([approval(9, false), in_notice]);
    state.assume_menu_bar(Some(true));
    for number in [9, 12] {
        let (_, label, enabled) = approve_item(&state, number);
        assert_eq!((label, enabled), (format!("Approve #{number}"), false));
    }
    for entry in ["need-9", "need-12"] {
        assert!(!state.approve_need(entry), "{entry}");
    }
    assert!(approvals(&mut sent).is_empty());
}

/// Catches an approval on old data, and a number that stays after the connection is lost.
#[test]
fn without_a_connection_the_menu_lists_no_entry_and_the_number_is_zero() {
    let (mut state, _sent) = state_with([approval(9, true)]);
    state.assume_menu_bar(Some(true));
    let look = |state: &AppState| state.menu_bar.icon.as_ref().expect("icon").look();
    assert_eq!(look(&state).count, 1);
    type Break = fn(&mut AppState);
    let breaks: [(&str, Break); 3] = [
        ("- Restarting server", |s| {
            s.server.phase = ServerPhase::Restarting;
        }),
        ("- Idle", |s| s.sse_live = false),
        ("- Signed out", |s| s.signed_out = true),
    ];
    for (words, break_connection) in breaks {
        break_connection(&mut state);
        state.sync_presence();
        assert_eq!(look(&state).count, 0, "{words}");
        assert_eq!(look(&state).lines, menu(&state), "{words}");
        assert_eq!(lines(&state)[0], words);
        assert_eq!(lines(&state)[1..], LAST);
        state.server.phase = ServerPhase::Ready;
    }
}

/// Catches a badge switch that also takes the number off the icon.
#[test]
fn the_icon_keeps_its_number_while_the_badge_is_off() {
    let (mut state, _sent) = state_with([approval(9, true), budget()]);
    state.assume_menu_bar(Some(true));
    assert_eq!(state.dock_badge_count(), 2);
    state.toggle_app_badge();
    assert_eq!(state.dock_badge_count(), 0);
    let count = |state: &AppState| state.menu_bar.icon.as_ref().expect("icon").look().count;
    assert_eq!(count(&state), 2);
    set_needs(&mut state, [approval(9, true)]);
    state.sync_presence();
    assert_eq!(count(&state), 1);
}

/// Catches a menu as wide as the screen, a line that breaks in two, and entries that a long group
/// hides without a word.
#[test]
fn a_long_title_is_cut_to_one_line_and_a_long_group_ends_with_all_of_them() {
    let title = format!("First line\nsecond\tline {}", "word ".repeat(40));
    let mut long = approval(9, true);
    long["item"] = item(9, &title);
    let (mut state, _sent) = state_with([long]);
    if let Some(entry) = state
        .desk
        .running
        .first_mut()
        .and_then(|run| run.item.as_mut())
    {
        entry.title = title;
    }
    let now = 1_796_766_360_000;
    let drawn = labels(&tray_items(&menu(&state), now));
    assert!(
        drawn[1].starts_with("#9 First line second line word"),
        "{drawn:?}"
    );
    assert!(drawn[1].ends_with('…'), "{drawn:?}");
    assert!(
        drawn[4].contains("… · ") && drawn[4].ends_with(" min"),
        "{drawn:?}"
    );
    for line in [&drawn[1], &drawn[4]] {
        assert!(!line.contains(['\n', '\t']), "{line}");
        assert!((58..=60).contains(&line.chars().count()), "{line}");
    }

    set_needs(&mut state, (1..=14).map(|n| approval(n, true)));
    let group = lines(&state);
    assert_eq!(group[16], "Approve #8");
    assert_eq!(group[17], "Show all 14");
    assert_eq!(group[18], "---");

    let run = state.desk.running[0].clone();
    state.desk.running = vec![run; 7];
    let group = lines(&state);
    let heading = group.iter().position(|line| line == "# Running");
    let group = &group[heading.expect("heading") + 1..];
    assert!(group[..5].iter().all(|line| line.starts_with("#142 ")));
    assert_eq!(group[5..7], ["Show all 7", "---"]);
}

/// Catches a menu that shows the time of the last update, or that counts from another moment.
#[test]
fn the_elapsed_time_follows_the_time_of_the_opening() {
    let (mut state, _sent) = state_with([]);
    let started = "2026-12-08T21:40:00Z";
    state.desk.running[0].attempt.started_at = started.to_owned();
    let started = chrono::DateTime::parse_from_rfc3339(started).expect("time");
    let menu = menu(&state);
    let line = |seconds: i64| {
        let now = started.timestamp_millis() + seconds * 1000;
        let drawn = labels(&tray_items(&menu, now));
        drawn[1].rsplit_once(" · ").expect("time").1.to_owned()
    };
    let drawn = [-5, 59, 12 * 60 + 59, 64 * 60].map(line);
    assert_eq!(drawn, ["0 min", "0 min", "12 min", "1 h 4 min"]);
}

/// Catches an entry that names an issue without its repository while another one has the same
/// number.
#[test]
fn the_repository_comes_first_only_when_the_instance_has_several() {
    let (mut state, _sent) = state_with([approval(9, true)]);
    assert_eq!(lines(&state)[1], "#9 Fix the login redirect");
    let project = state.projects.get_mut("core").expect("project");
    project.repositories.push("acme/docs".to_owned());
    assert_eq!(lines(&state)[1], "acme/core#9 Fix the login redirect");
}

/// Catches an item that does nothing, or something else than its label says.
#[test]
fn the_id_of_every_drawn_item_does_what_its_label_says() {
    let mount = || {
        let mut window = None;
        let (rt, sent) = mount_scene("agent-detail", (1360.0, 860.0), |state| {
            let needs = [approval(9, true), budget(), failure(7)];
            set_needs(state, needs.into_iter().chain((20..30).map(failure)));
            state.server.pid = None;
            state.assume_menu_bar(Some(true));
            window = Some(Requests::attach(state));
        });
        (rt, sent, window.expect("window"))
    };
    let (rt, ..) = mount();
    let running = rt.state.desk.running[0].run.id.clone();
    let items = drawn(&tray_items(&menu(&rt.state), 0));
    let id = |label: &str| {
        let item = items.iter().find(|(_, text, _)| text.starts_with(label));
        let (id, _, enabled) = item.unwrap_or_else(|| panic!("{label}: {items:?}"));
        assert!(enabled, "{label}");
        id.clone()
    };
    let task = Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number: 139,
    };
    for (label, page) in [
        ("#9 Fix the login redirect", run_page("run-9")),
        ("Cycle budget reached", task),
        ("Run failed in core/implement", run_page("run-7")),
        ("Show all 11", Route::Overview),
    ] {
        let (mut rt, _sent, window) = mount();
        pick(&mut rt, &id(label));
        assert_eq!(rt.state.route, page, "{label}");
        assert_eq!(window.take(), ["open"], "{label}");
    }

    let (mut rt, mut sent, window) = mount();
    approvals(&mut sent);
    pick(&mut rt, &id("Approve #9"));
    assert_eq!(approvals(&mut sent), ["run-9"]);
    assert!(window.take().is_empty());
    pick(&mut rt, &id("#142 "));
    let drawer = rt.state.run_drawer.as_ref();
    assert_eq!(drawer.map(|drawer| &drawer.run_id), Some(&running));
    assert_eq!(window.take(), ["open"]);
    pick(&mut rt, &id("Open usine"));
    assert!(window.take().contains(&"open".to_owned()));
    pick(&mut rt, &id("Settings…"));
    assert!(rt.state.app_settings_open);
    assert_eq!(window.take(), ["open"]);
    assert_eq!(rt.shell_request, None);
    pick(&mut rt, &id("Quit usine"));
    assert_eq!(rt.shell_request, Some(Shell::Quit));
}

/// Catches a hint that names a key which does something else, because the operator changed it.
#[test]
fn the_hints_follow_the_key_bindings_of_the_operator() {
    let (mut state, _sent) = state_with([]);
    let hints = |state: &AppState| {
        let hints = menu(state).into_iter().filter_map(|line| match line {
            MenuLine::Item {
                shortcut: Some(shortcut),
                call,
                ..
            } => Some((call.to_string(), shortcut)),
            _ => None,
        });
        hints.collect::<Vec<_>>()
    };
    let shortcut = |keys: &str| keys.parse::<rune::Shortcut>().expect("shortcut");
    let expected = [
        ("settings.open".to_owned(), shortcut("mod+,")),
        ("app.quit".to_owned(), shortcut("mod+q")),
    ];
    assert_eq!(hints(&state), expected);

    let keymap = json!({ "mod+q": null, "mod+shift+e": "app.quit" });
    assert!(state.commands.set_keymap(&keymap).is_empty());
    assert_eq!(hints(&state)[1].1, shortcut("mod+shift+e"));
}

/// Catches a number that has no picture, or the picture of another number.
#[test]
fn each_count_has_its_own_picture_up_to_nine() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("packaging/tray");
    let names = (1..=9).map(|count| format!("usine-{count}.png"));
    let names = std::iter::once("usine.png".to_owned()).chain(names);
    for (count, file) in names.chain(["usine-9-plus.png".to_owned()]).enumerate() {
        let picture = std::fs::read(folder.join(&file)).expect("picture");
        assert!(rune::TrayIcon::from_png(&picture).is_ok(), "{file}");
        assert_eq!(numbered(count), picture, "{file}");
    }
    assert_eq!(numbered(14), numbered(10));
    assert_eq!(
        [0, 1, 3].map(name),
        ["usine", "usine: 1 needs you", "usine: 3 need you"]
    );
}

fn pick(rt: &mut Runtime<AppState>, id: &str) {
    rt.update(|s, tx| s.on_tray_event(TrayEvent::Menu(id.to_owned()), tx));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn run_page(run: &str) -> Route {
    Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: run.to_owned(),
    }
}

fn close(rt: &mut Runtime<AppState>) -> CloseResponse {
    let mut answer = None;
    rt.update(|s, tx| answer = Some(s.on_close_request(tx)));
    answer.expect("answer")
}

/// Catches an approval that needs its button on screen, an item that approves another run, one that is sent twice
/// or reports a lost connection the second time, one for an entry that is gone from a menu that was
/// already open, and one of an entry that isn't an approval.
#[test]
fn an_approval_from_the_menu_is_sent_once_while_no_page_shows_the_entry() {
    let mut failed = failure(7);
    failed["can"] = json!({ "approve": { "allowed": true } });
    for scene in ["agent-detail", "app-settings"] {
        let (mut rt, mut sent) = mount_scene(scene, (1360.0, 860.0), |state| {
            let approvals = [9, 12, 17].map(|number| approval(number, true));
            set_needs(state, approvals.into_iter().chain([failed.clone()]));
            state.assume_menu_bar(Some(true));
        });
        assert_eq!(close(&mut rt), CloseResponse::Defer);
        approvals(&mut sent);
        let (approve, label, enabled) = approve_item(&rt.state, 12);
        assert_eq!((label.as_str(), enabled), ("Approve #12", true), "{scene}");
        pick(&mut rt, &approve);
        assert_eq!(approvals(&mut sent), ["run-12"], "{scene}");
        let (_, label, enabled) = approve_item(&rt.state, 12);
        assert_eq!((label.as_str(), enabled), ("Approving…", false), "{scene}");
        assert!(approve_item(&rt.state, 9).2, "{scene}");

        rt.update(|s, _| {
            set_needs(s, [approval(9, true), approval(12, true), failed.clone()]);
        });
        for entry in ["need-12", "need-17", "need-404", "failed-7"] {
            pick(&mut rt, &format!("need.approve:{entry}"));
            assert!(approvals(&mut sent).is_empty(), "{scene}: {entry}");
            assert_eq!(rt.state.approval_refusal(entry), None, "{scene}: {entry}");
        }
        assert!(!rt.state.has_error_toast(""), "{scene}");
        assert!(rt.state.menu_bar.window_hidden, "{scene}");
    }
}

/// Catches a button in the window that leaves the menu offering the same approval.
#[test]
fn an_approval_from_the_window_shows_in_the_menu_at_once() {
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(12, true)]);
        state.assume_menu_bar(Some(true));
    });
    approvals(&mut sent);
    rt.click("need-notice-action-need-12-0");
    assert_eq!(approvals(&mut sent), ["run-12"]);
    let label = |number| approve_item(&rt.state, number).1;
    assert_eq!([9, 12].map(label), ["Approve #9", "Approving…"]);
}

/// Catches an approval that goes around the question whether to cancel the run, and one that the
/// question still blocks on a page that doesn't show it.
#[test]
fn an_approval_from_the_menu_waits_while_the_window_asks_whether_to_cancel_the_run() {
    let mut window = None;
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(12, true)]);
        state.assume_menu_bar(Some(true));
        window = Some(Requests::attach(state));
    });
    let window = window.expect("window");
    rt.click("need-cancel-run-need-9");
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("need-confirm-cancel-need-9").is_some());
    let approve = ids::NEED_APPROVE.on("need-9");
    assert!(!rt.state.commands.can_run(&approve, &rt.state));
    approvals(&mut sent);
    pick(&mut rt, "need.approve:need-9");
    assert!(approvals(&mut sent).is_empty());
    // A press on a button that was drawn before the question.
    let action = NeedView::from_raw(approval(9, true)).actions().remove(0);
    rt.update(|s, tx| s.trigger_operation_action(action, tx));
    assert!(approvals(&mut sent).is_empty());
    assert_eq!(window.take(), ["open"]);
    pick(&mut rt, "need.approve:need-12");
    assert_eq!(approvals(&mut sent), ["run-12"]);

    // Another window covers it, so its page can be out of date, but not the question.
    rt.update(|s, _| s.on_window_visibility(false));
    pick(&mut rt, "need.approve:need-9");
    assert!(approvals(&mut sent).is_empty());
    assert_eq!(window.take(), ["open"]);

    assert_eq!(close(&mut rt), CloseResponse::Defer);
    assert_eq!(window.take(), ["hide"]);
    pick(&mut rt, "need.approve:need-9");
    assert!(approvals(&mut sent).is_empty());
    assert_eq!(window.take(), ["open"]);

    pick(&mut rt, "need.open:need-12");
    assert_eq!(rt.state.route, run_page("run-12"));
    pick(&mut rt, "need.approve:need-9");
    assert_eq!(approvals(&mut sent), ["run-9"]);
}

/// Catches an approval that goes around the question in the notification tray, above a page that
/// has the entry too or not, a question that holds back another run, and a button under the tray
/// that looks ready and does nothing.
#[test]
fn an_approval_from_the_menu_waits_while_the_notification_tray_asks_whether_to_cancel_the_run() {
    for scene in ["overview", "agent-detail"] {
        let mut window = None;
        let (mut rt, mut sent) = mount_scene(scene, (1360.0, 860.0), |state| {
            set_needs(state, [approval(9, true), approval(12, true)]);
            state.assume_menu_bar(Some(true));
            window = Some(Requests::attach(state));
        });
        let window = window.expect("window");
        for button in ["toolbar-notifications", "tray-need-cancel-run-need-9"] {
            rt.click(button);
            rt.settle_all();
            rt.frame(1.0 / 60.0);
        }
        approvals(&mut sent);
        pick(&mut rt, "need.approve:need-9");
        assert!(approvals(&mut sent).is_empty(), "{scene}");
        assert_eq!(window.take(), ["open"], "{scene}");
        assert!(rt.find("tray-need-confirm-cancel-need-9").is_some());
        if scene == "overview" {
            let under_tray = |key| accessibility_node(&rt, key)["states"].to_string();
            assert!(under_tray("need-notice-action-need-9-0").contains("disabled"));
            assert!(!under_tray("need-notice-action-need-12-0").contains("disabled"));
        }
        pick(&mut rt, "need.approve:need-12");
        assert_eq!(approvals(&mut sent), ["run-12"], "{scene}");

        rt.click("tray-need-keep-running-need-9");
        pick(&mut rt, "need.approve:need-9");
        assert_eq!(approvals(&mut sent), ["run-9"], "{scene}");
    }
}

/// Catches a question that nobody can answer any more and that still holds back the approval.
#[test]
fn an_approval_from_the_menu_is_sent_once_the_page_that_asked_is_gone() {
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true)]);
        state.assume_menu_bar(Some(true));
    });
    rt.click("need-cancel-run-need-9");
    approvals(&mut sent);
    let mut setup = AppState::new(PathBuf::from("/tmp/usine-menu-bar-test"), None);
    let scene = scenes().iter().find(|(name, _)| *name == "setup");
    scene.expect("scene").1(&mut setup);
    let shell = setup.overview.expect("overview");
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::OverviewShellLoaded(shell), tx));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, Route::Setup);
    pick(&mut rt, "need.approve:need-9");
    assert_eq!(approvals(&mut sent), ["run-9"]);
}

/// Catches a question that goes away with its section and still holds back the approval, and one
/// that an unrelated edit of the layout answers.
#[test]
fn a_layout_without_the_section_that_asks_takes_its_question_away() {
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true)]);
        state.assume_menu_bar(Some(true));
    });
    let arrange = |rt: &mut Runtime<AppState>, layout: Value| {
        let config = OperatorConfig {
            layout,
            ..OperatorConfig::default()
        };
        rt.update(|s, tx| {
            s.apply_backend_event(BackendEvent::OperatorConfigLoaded(Ok(config)), tx);
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    };
    rt.click("need-cancel-run-need-9");
    arrange(&mut rt, json!({ "overview": ["running", "..."] }));
    assert!(rt.find("need-confirm-cancel-need-9").is_some());
    approvals(&mut sent);
    let (approve, ..) = approve_item(&rt.state, 9);
    pick(&mut rt, &approve);
    assert!(approvals(&mut sent).is_empty());

    arrange(&mut rt, json!({ "overview": ["running"] }));
    assert!(rt.find("need-confirm-cancel-need-9").is_none());
    pick(&mut rt, &approve);
    assert_eq!(approvals(&mut sent), ["run-9"]);
}

/// Catches a retry that the last picture of a hidden window blocks.
#[test]
fn a_refused_approval_can_be_sent_again_while_the_window_is_not_drawn() {
    type Leave = fn(&mut AppState, &mut rune::Tx);
    let leaves: [Leave; 2] = [
        |state, tx| assert_eq!(state.on_close_request(tx), CloseResponse::Defer),
        |state, _| state.on_window_visibility(false),
    ];
    for leave in leaves {
        let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            set_needs(state, [approval(9, true)]);
            state.assume_menu_bar(Some(true));
        });
        approvals(&mut sent);
        rt.click("need-notice-action-need-9-0");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let approval = sent_approval(&mut sent, "run-9");
        // One update draws nothing in between, as in a window that no one sees.
        rt.update(|s, tx| {
            leave(s, tx);
            s.apply_backend_event(answered(&approval, Some("The branch is gone")), tx);
            s.on_tray_event(TrayEvent::Menu("need.approve:need-9".to_owned()), tx);
        });
        assert_eq!(approvals(&mut sent), ["run-9"]);
    }
}

/// Catches a script whose approval the menu goes around.
#[test]
fn the_menu_runs_the_command_that_a_script_put_in_place_of_approving() {
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true)]);
        let own = crate::commands::Command::on_target(ids::NEED_APPROVE, |s, entry, _| {
            s.push_toast(format!("Asked about {entry}"), false);
        });
        let acme = crate::registry::Owner::Script("acme".to_owned());
        state.commands.register_for(acme, own);
    });
    pick(&mut rt, "need.approve:need-9");
    assert!(rt.state.has_toast("Asked about need-9"));
    assert!(approvals(&mut sent).is_empty());
}

/// Catches an entry that opens behind the hidden window or behind a dialog, or another page than
/// its notification opens.
#[test]
fn a_picked_entry_shows_the_window_and_opens_the_page_of_its_notification() {
    let mut window = None;
    let (mut rt, _sent) = mount_scene("app-settings", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true)]);
        state.assume_menu_bar(Some(true));
        window = Some(Requests::attach(state));
    });
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    pick(&mut rt, "need.open:need-9");
    assert_eq!(window.expect("window").take(), ["hide", "open"]);
    assert!(!rt.state.app_settings_open);
    assert_eq!(rt.state.route, run_page("run-9"));
}

/// Catches an app that can't be closed, and one that runs on without any sign of it.
#[test]
fn closing_hides_the_window_only_while_the_system_shows_the_icon() {
    let answers = [
        (Some(true), CloseResponse::Defer),
        (Some(false), CloseResponse::Close),
        (None, CloseResponse::Close),
    ];
    for (shown, answer) in answers {
        let mut window = None;
        let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.assume_menu_bar(shown);
            window = Some(Requests::attach(state));
        });
        let window = window.expect("window");
        assert_eq!(close(&mut rt), answer, "{shown:?}");
        let hides = answer == CloseResponse::Defer;
        assert_eq!(window.take().concat(), if hides { "hide" } else { "" });
        rt.update(|s, tx| {
            s.run_command(ids::MENU_BAR_TOGGLE, tx);
        });
        assert_eq!(window.take().concat(), if hides { "open" } else { "" });
        assert_eq!(close(&mut rt), CloseResponse::Close, "{shown:?}");
        assert!(window.take().is_empty(), "{shown:?}");
    }
}

/// Catches a window that nothing can bring back once its icon goes away.
#[test]
fn the_window_shows_again_when_the_system_or_an_edit_takes_the_icon_away() {
    let hidden = || {
        let mut window = None;
        let (mut rt, sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.assume_menu_bar(Some(true));
            window = Some(Requests::attach(state));
        });
        assert_eq!(close(&mut rt), CloseResponse::Defer);
        let window = window.expect("window");
        assert_eq!(window.take(), ["hide"]);
        (rt, sent, window)
    };
    let (mut rt, _sent, window) = hidden();
    rt.update(|s, tx| {
        s.menu_bar.icon = Some(super::Icon::still(Some(false)));
        s.on_tray_event(TrayEvent::HostChanged(false), tx);
    });
    assert_eq!(window.take(), ["open"]);

    let (mut rt, _sent, window) = hidden();
    let edited = BackendEvent::PresenceLoaded(Presence {
        app_badge: true,
        menu_bar: false,
    });
    rt.update(|s, tx| s.apply_backend_event(edited, tx));
    assert_eq!(window.take(), ["open"]);
}

/// Catches a press on the icon that leaves the window hidden, or that drops the token without which
/// a Wayland desktop keeps it in the background.
#[test]
fn a_press_on_the_icon_shows_the_window_with_the_token_of_the_desktop() {
    let (mut state, _sent) = state_with([]);
    let window = Requests::attach(&mut state);
    let mut tx = rune::Tx::at(1.0);
    for token in [None, Some("wl-7".to_owned())] {
        state.on_tray_event(TrayEvent::Activate { token }, &mut tx);
    }
    assert_eq!(window.take(), ["open", "activate wl-7"]);
}

/// Catches a quit that interrupts runs without a word, a question that a remote instance or a
/// logout doesn't need, and one whose first key press quits.
#[test]
fn quitting_asks_only_when_it_stops_a_server_with_runs() {
    let quits = |pid: Option<u32>, runs: bool| {
        let mut window = None;
        let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.server.pid = pid;
            if !runs {
                state.desk.running.clear();
            }
            window = Some(Requests::attach(state));
        });
        pick(&mut rt, "app.quit");
        let asks = rt.state.asks_to_quit();
        let asked = window.expect("window").take();
        assert_eq!(asked.concat(), if asks { "open" } else { "" });
        assert_eq!(rt.shell_request, (!asks).then_some(Shell::Quit));
        let mut logout = None;
        let mut again = None;
        rt.update(|s, tx| {
            logout = Some(s.on_quit_request(QuitReason::SessionEnd, tx));
            again = Some(s.on_quit_request(QuitReason::User, tx));
        });
        assert_eq!(logout, Some(QuitResponse::Quit));
        assert_eq!(asks, again == Some(QuitResponse::Defer));
        (rt, asks)
    };
    assert!(!quits(None, true).1);
    assert!(!quits(Some(4190), false).1);

    let (mut rt, asks) = quits(Some(4190), true);
    assert!(asks);
    let focused = rt.elements().into_iter().find(|e| e.focused);
    assert_eq!(focused.and_then(|e| e.label).as_deref(), Some("Cancel"));
    rt.key(rune::Key::Escape.into());
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.asks_to_quit());
    assert_eq!(rt.shell_request, None);

    let (mut confirmed, _) = quits(Some(4190), true);
    confirmed.click("quit-confirm-btn");
    assert_eq!(confirmed.shell_request, Some(Shell::Quit));

    // The last run ends while the question is open.
    pick(&mut rt, "app.quit");
    assert!(rt.state.asks_to_quit());
    let desk = usine_rune_core::api::types::DeskView::default();
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
    assert!(!rt.state.asks_to_quit());
}

type Record<T> = Rc<RefCell<Vec<T>>>;

/// Services that keep what the app asks of them: the questions about opening at login, and the
/// notifications.
fn recording_system() -> (System, Record<Question>, Record<rune_notify::Notification>) {
    let (questions, posted) = (Record::default(), Record::default());
    let (asked, shown) = (Rc::clone(&questions), Rc::clone(&posted));
    let system = System {
        app: None,
        post: Box::new(move |notification: &rune_notify::Notification| {
            shown.borrow_mut().push(notification.clone());
        }),
        ask_about_login: Box::new(move |question| asked.borrow_mut().push(question)),
    };
    (system, questions, posted)
}

/// Catches a scene in a real window that makes an icon, posts a notification, or changes whether
/// usine opens at login, and one whose window hides behind an icon that isn't there.
#[test]
fn a_scene_in_a_window_leaves_the_system_alone_and_closes() {
    let start = || AppState::new(PathBuf::from("/tmp/usine-menu-bar-test"), None);
    let app = App::new(AppSpec::new(
        "usine",
        (1360.0, 860.0),
        start,
        crate::ui::view,
    ));
    for (name, setup) in scenes() {
        let mut state = start();
        setup(&mut state);
        let (mut system, questions, posted) = recording_system();
        system.app = Some(app.handle());
        let window = Requests::default();
        state.start_outside_window(Box::new(window.clone()), Some(system));
        assert!(state.app_handle().is_none(), "{name}");

        let mut tx = rune::Tx::at(1.0);
        let presence = Presence {
            app_badge: true,
            menu_bar: true,
        };
        state.apply_backend_event(BackendEvent::PresenceLoaded(presence), &mut tx);
        state.toggle_login_item();
        assert_eq!(questions.take(), [], "{name}");
        for numbers in [&[9][..], &[9, 12]] {
            let need = |number: &u64| NeedView::from_raw(approval(*number, true));
            let loaded = BackendEvent::AttentionLoaded {
                needs_you: numbers.iter().map(need).collect(),
                dismissed_needs: Vec::new(),
            };
            state.apply_backend_event(loaded, &mut tx);
        }
        assert_eq!(posted.take(), [], "{name}");
        window.take();
        assert_eq!(state.on_close_request(&mut tx), CloseResponse::Close);
        assert!(window.take().is_empty(), "{name}");
    }
}

/// Catches an app that never asks the system whether it opens at login, and one that posts no
/// notification of a new entry or of a refused approval.
#[test]
fn the_window_of_a_started_app_brings_the_services_of_the_system() {
    let (mut state, _sent) = state_with([]);
    state.is_scene_fixture = false;
    let (system, questions, posted) = recording_system();
    state.start_outside_window(Box::new(Requests::default()), Some(system));
    assert!(matches!(questions.take()[..], [Question::Status { .. }]));

    let mut tx = rune::Tx::at(1.0);
    let mut load = |state: &mut AppState, numbers: &[u64]| {
        let need = |number: &u64| NeedView::from_raw(approval(*number, true));
        let loaded = BackendEvent::AttentionLoaded {
            needs_you: numbers.iter().map(need).collect(),
            dismissed_needs: Vec::new(),
        };
        state.apply_backend_event(loaded, &mut tx);
        posted.take()
    };
    let about_run_12 = |id: &str, title: &str, body: &str| {
        rune_notify::Notification::new(id, title)
            .body(body)
            .info("kind", "run")
            .info("run_id", "run-12")
            .info("project", "core")
            .info("repository", "acme/core")
            .info("number", "12")
    };
    assert_eq!(load(&mut state, &[9]), []);
    let need = NeedView::from_raw(approval(12, true));
    let new = about_run_12("need-12", &need.title(), &need.summary());
    assert_eq!(load(&mut state, &[9, 12]), [new]);

    assert!(state.approve_need("need-12"));
    let refused = BackendEvent::RunActionFinished {
        run_id: "run-12".to_owned(),
        label: "Approve".to_owned(),
        error: Some("The branch is gone".to_owned()),
    };
    state.apply_backend_event(refused, &mut rune::Tx::at(2.0));
    let refusal = about_run_12(
        "usine-refused-need-12",
        "Couldn't approve #12",
        "The branch is gone",
    );
    assert_eq!(posted.take(), [refusal]);
}

/// Catches a choice that is lost at the next start, or that is saved as the other one.
#[test]
fn turning_the_icon_off_saves_only_that() {
    let (mut state, mut sent) = state_with([]);
    let mut tx = rune::Tx::at(1.0);
    while sent.try_recv().is_ok() {}
    state.run_command(ids::MENU_BAR_TOGGLE, &mut tx);
    assert!(matches!(
        sent.try_recv(),
        Ok(AppCommand::ChangePresence(PresenceChange::MenuBar(false)))
    ));
}

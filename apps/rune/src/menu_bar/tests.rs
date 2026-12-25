use std::path::PathBuf;

use rune::login_item::{LoginItemError, LoginItemStatus};
use rune::{CloseResponse, QuitReason, QuitResponse, Runtime, TrayEvent, TrayItem};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::NeedView;
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind, ServerPhase};
use usine_rune_core::config::Presence;

use super::MenuLine;
use super::icon::{name, numbered};
use super::model::{menu, tray_items};
use crate::commands::{CommandCall, ids};
use crate::state::{AppState, Route, scenes};
use crate::ui::tests_layout::mount_scene;

type Sent = UnboundedReceiver<AppCommand>;

fn approval(number: u64, allowed: bool) -> Value {
    json!({
        "_tag": "ApprovalNeed", "id": format!("need-{number}"), "runId": format!("run-{number}"),
        "repository": "acme/core", "loop": "core/implement",
        "can": { "approve": { "allowed": allowed } },
        "item": item(number, "Fix the login redirect"),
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

fn labels(items: &[TrayItem]) -> Vec<String> {
    let label = |item: &TrayItem| match item {
        TrayItem::Action { label, .. } => Some(label.clone()),
        TrayItem::KeyEquivalent { item, .. } => match item.as_ref() {
            TrayItem::Action { label, .. } => Some(label.clone()),
            _ => None,
        },
        _ => None,
    };
    items.iter().filter_map(label).collect()
}

fn approvals(sent: &mut Sent) -> Vec<String> {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let runs = sent.filter_map(|command| match command {
        AppCommand::RunAction {
            run_id,
            action: RunActionKind::Approve,
        } => Some(run_id),
        _ => None,
    });
    runs.collect()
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
    let menu = lines(&state);
    assert_eq!([&menu[2], &menu[4]], ["(Approve #9)", "(Approve #12)"]);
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

/// Catches an item that does nothing: an ID that is no command, or a target it doesn't accept.
#[test]
fn the_id_of_every_item_reads_back_as_a_command_that_can_run() {
    let needs = [approval(9, true), budget(), failure(7)];
    let many = needs.into_iter().chain((20..30).map(failure));
    let (state, _sent) = state_with(many);
    let mut found = Vec::new();
    for line in menu(&state) {
        if let MenuLine::Item { call, .. } = line {
            let read = CommandCall::from(call.to_string().as_str());
            assert_eq!(read, call);
            assert!(state.commands.can_run(&read, &state), "{call}");
            found.push(read.id);
        }
    }
    for id in [
        ids::NEED_OPEN,
        ids::NEED_APPROVE,
        ids::RUN_OPEN,
        ids::NAV_OVERVIEW,
        ids::WINDOW_SHOW,
        ids::SETTINGS_OPEN,
        ids::APP_QUIT,
    ] {
        assert!(found.contains(&id), "{id}");
    }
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
    let pictures: Vec<&[u8]> = (0..=10).map(numbered).collect();
    for (index, picture) in pictures.iter().enumerate() {
        assert!(rune::TrayIcon::from_png(picture).is_ok(), "{index}");
        assert_eq!(pictures.iter().position(|p| p == picture), Some(index));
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

fn close(rt: &mut Runtime<AppState>) -> CloseResponse {
    let mut answer = None;
    rt.update(|s, tx| answer = Some(s.on_close_request(tx)));
    answer.expect("answer")
}

/// Catches an approval that needs its button on screen, one that is sent twice, and one for an
/// entry that is gone from a menu that was already open.
#[test]
fn an_approval_from_the_menu_is_sent_once_while_no_page_shows_the_entry() {
    for scene in ["agent-detail", "app-settings"] {
        let (mut rt, mut sent) = mount_scene(scene, (1360.0, 860.0), |state| {
            set_needs(state, [approval(9, true)]);
            state.assume_menu_bar(Some(true));
        });
        assert_eq!(close(&mut rt), CloseResponse::Defer);
        approvals(&mut sent);
        pick(&mut rt, "need.approve:need-9");
        assert_eq!(approvals(&mut sent), ["run-9"], "{scene}");
        pick(&mut rt, "need.approve:need-9");
        pick(&mut rt, "need.approve:need-404");
        assert!(approvals(&mut sent).is_empty(), "{scene}");
        assert!(rt.state.menu_bar.window_hidden, "{scene}");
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
    let (mut rt, _sent) = mount_scene("app-settings", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true)]);
        state.assume_menu_bar(Some(true));
    });
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    pick(&mut rt, "need.open:need-9");
    assert!(!rt.state.menu_bar.window_hidden);
    assert!(!rt.state.app_settings_open);
    let run = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-9".to_owned(),
    };
    assert_eq!(rt.state.route, run);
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
        let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.assume_menu_bar(shown);
        });
        assert_eq!(close(&mut rt), answer, "{shown:?}");
        rt.update(|s, tx| {
            s.run_command(ids::MENU_BAR_TOGGLE, tx);
        });
        assert!(!rt.state.menu_bar.window_hidden, "{shown:?}");
        assert_eq!(close(&mut rt), CloseResponse::Close, "{shown:?}");
    }
}

/// Catches a window that nothing can bring back once its icon goes away.
#[test]
fn the_window_shows_again_when_the_system_or_an_edit_takes_the_icon_away() {
    let hidden = || {
        let (mut rt, sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.assume_menu_bar(Some(true));
        });
        assert_eq!(close(&mut rt), CloseResponse::Defer);
        assert!(rt.state.menu_bar.window_hidden);
        (rt, sent)
    };
    let (mut rt, _sent) = hidden();
    rt.update(|s, tx| {
        s.menu_bar.icon = Some(super::Icon::still(Some(false)));
        s.on_tray_event(TrayEvent::HostChanged(false), tx);
    });
    assert!(!rt.state.menu_bar.window_hidden);

    let (mut rt, _sent) = hidden();
    let edited = BackendEvent::PresenceLoaded(Presence {
        app_badge: true,
        menu_bar: false,
    });
    rt.update(|s, tx| s.apply_backend_event(edited, tx));
    assert!(!rt.state.menu_bar.window_hidden);
}

/// Catches a quit that interrupts runs without a word, a question that a remote instance or a
/// logout doesn't need, and one whose first key press quits.
#[test]
fn quitting_asks_only_when_it_stops_a_server_with_runs() {
    let quits = |pid: Option<u32>, runs: bool| {
        let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.server.pid = pid;
            if !runs {
                state.desk.running.clear();
            }
        });
        pick(&mut rt, "app.quit");
        let mut logout = None;
        let mut again = None;
        rt.update(|s, tx| {
            logout = Some(s.on_quit_request(QuitReason::SessionEnd, tx));
            again = Some(s.on_quit_request(QuitReason::User, tx));
        });
        assert_eq!(logout, Some(QuitResponse::Quit));
        let asks = rt.state.asks_to_quit();
        assert_eq!(asks, again == Some(QuitResponse::Defer));
        (rt, asks)
    };
    assert!(!quits(None, true).1);
    assert!(!quits(Some(4190), false).1);

    let (mut rt, asks) = quits(Some(4190), true);
    assert!(asks);
    assert!(rt.find("quit-confirm-btn").is_some());
    let focused = rt.elements().into_iter().find(|e| e.focused);
    assert_eq!(focused.and_then(|e| e.label).as_deref(), Some("Cancel"));
    rt.key(rune::Key::Escape.into());
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.asks_to_quit());

    // The last run ends while the question is open.
    pick(&mut rt, "app.quit");
    assert!(rt.state.asks_to_quit());
    let desk = usine_rune_core::api::types::DeskView::default();
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
    assert!(!rt.state.asks_to_quit());
}

/// Catches a switch that says on while the system says off, and a refusal that nobody sees.
#[test]
fn opening_at_login_moves_at_once_and_back_when_the_system_refuses() {
    let (mut state, _sent) = state_with([]);
    state.assume_login_item(LoginItemStatus::Disabled);
    let mut tx = rune::Tx::at(1.0);
    state.run_command(ids::LOGIN_ITEM_TOGGLE, &mut tx);
    assert!(state.opens_at_login());
    let refused = LoginItemError::Denied("a policy forbids it".to_owned());
    state.on_login_change(true, Err(refused));
    assert!(!state.opens_at_login());
    assert!(state.has_error_toast("a policy forbids it"));

    state.run_command(ids::LOGIN_ITEM_TOGGLE, &mut tx);
    state.on_login_change(true, Ok(LoginItemStatus::RequiresApproval));
    assert!(state.opens_at_login() && state.login_off_in_system());

    for outside in [LoginItemStatus::NotFound, LoginItemStatus::Unsupported] {
        state.assume_login_item(outside);
        assert!(!state.run_command(ids::LOGIN_ITEM_TOGGLE, &mut tx));
    }
}

/// Catches a choice that is lost at the next start, or that resets the badge.
#[test]
fn turning_the_icon_off_saves_only_that() {
    let (mut state, mut sent) = state_with([]);
    let mut tx = rune::Tx::at(1.0);
    while sent.try_recv().is_ok() {}
    state.run_command(ids::MENU_BAR_TOGGLE, &mut tx);
    let saved = Presence {
        app_badge: true,
        menu_bar: false,
    };
    assert!(matches!(sent.try_recv(), Ok(AppCommand::SetPresence(presence)) if presence == saved));
}

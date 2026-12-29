//! Tabs through the window, as the operator uses them.

use rune::{Key, KeyEvent, Mods, PhysicalInput, PointerButton, Runtime, TextEdit};
use serde_json::json;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::FactoryOverview;
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};
use usine_rune_core::config::{
    ConnectionKind, OperatorConfig, ReviewComments, SavedConnection, SavedPane, SavedWorkspace,
    WorkspaceMemory,
};

use crate::state::{AppState, Route, Tab, scenes};
use crate::ui::on_key;
use crate::ui::shell::tabs::tab_key;
use crate::ui::tests::{shifted, shortcut};
use crate::ui::tests_layout::mount_scene;

mod clicks;
mod details;
mod off;
mod opening;
mod reads;
mod run_forms;
mod saving;
mod scrolling;
mod setup;
mod strip;
mod task_pages;
mod temporary;
mod unsent;

type Window = (Runtime<AppState>, UnboundedReceiver<AppCommand>);

const FRAME: f64 = 1.0 / 60.0;

fn open(scene: &str, height: f32, mutate: impl FnOnce(&mut AppState)) -> Window {
    mount_scene(scene, (1360.0, height), |state| {
        state.show_tabs();
        mutate(state);
    })
}

fn settle(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(FRAME);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    settle(rt);
}

fn primary_click(rt: &mut Runtime<AppState>, key: &str) {
    let held = Mods {
        cmd: true,
        ..Mods::default()
    };
    rt.physical_input(PhysicalInput::Modifiers(held));
    click(rt, key);
    rt.physical_input(PhysicalInput::Modifiers(Mods::default()));
    settle(rt);
}

fn middle_click(rt: &mut Runtime<AppState>, key: &str) {
    click_with(rt, key, PointerButton::Middle);
}

fn secondary_click(rt: &mut Runtime<AppState>, key: &str) {
    click_with(rt, key, PointerButton::Secondary);
}

fn click_with(rt: &mut Runtime<AppState>, key: &str, button: PointerButton) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.button_down(x, y, button);
    rt.button_up(x, y, button);
    settle(rt);
}

fn press(rt: &mut Runtime<AppState>, ev: KeyEvent) {
    rt.key(ev);
    settle(rt);
}

/// Selects a tab with its key and draws one frame, the first one that shows the page.
fn select_for_one_frame(rt: &mut Runtime<AppState>, place: char) {
    rt.key(shortcut(place));
    rt.frame(FRAME);
}

fn wheel_over(rt: &mut Runtime<AppState>, key: &str, by: f32) {
    wheel_both(rt, key, [0.0, by]);
}

fn wheel_both(rt: &mut Runtime<AppState>, key: &str, by: [f32; 2]) {
    let (area, _) = rt.presented(key).unwrap_or_else(|| panic!("missing {key}"));
    // Near the edge, away from the areas inside this one.
    let (x, y) = (area[0] + 40.0, area[1] + area[3].min(48.0) / 2.0);
    rt.pointer_move(x, y);
    rt.wheel_xy(x, y, -by[0], -by[1]);
    // A thread counts as scrolled from the second frame on.
    rt.frame(FRAME);
    rt.frame(FRAME);
    settle(rt);
}

fn top(rt: &Runtime<AppState>, key: &str) -> f32 {
    let ([_, y, _, _], _) = rt
        .presented(key)
        .unwrap_or_else(|| panic!("missing {key} on screen"));
    y
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    settle(rt);
}

fn on_screen(rt: &Runtime<AppState>, text: &str) -> bool {
    let mut elements = rt.elements().into_iter();
    elements.any(|e| !e.exiting && e.text.is_some_and(|shown| shown.contains(text)))
}

/// Runs a command that has to be available.
fn run(rt: &mut Runtime<AppState>, call: &str) {
    rt.update(|state, tx| assert!(state.run_command(call, tx), "{call} can't run"));
    settle(rt);
}

fn sent(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

fn pages(state: &AppState) -> Vec<Route> {
    let tabs = state.workspace.tabs().iter();
    tabs.filter_map(|tab| state.tab_route(tab.id).cloned())
        .collect()
}

fn board() -> Route {
    Route::Board {
        project: "core".to_owned(),
    }
}

fn coding_agent() -> Route {
    Route::AgentDetail {
        agent: "coding-agent".to_owned(),
    }
}

fn scene(name: &str, state: &mut AppState) {
    let (_, set_up) = scenes()
        .iter()
        .find(|(scene, _)| *scene == name)
        .expect("a scene");
    set_up(state);
}

/// Catches a diff that comes back at its top or with its files open.
#[test]
fn a_diff_comes_back_at_the_same_row_with_its_folds() {
    let (mut rt, _rx) = open("task-files", 640.0, |_| {});
    let folded = |rt: &Runtime<AppState>| {
        let task = rt.state.active_task.as_ref().expect("the task");
        task.pr_diff_states[&188].collapsed(0)
    };
    click(&mut rt, "diff-file-header-188-0");
    assert!(folded(&rt));
    let start = top(&rt, "df1.n5");
    wheel_over(&mut rt, "pr-diff-view-188", 53.0);
    let left = top(&rt, "df1.n5");
    assert!(left < start - 30.0, "the diff scrolls: {start} to {left}");
    primary_click(&mut rt, "nav-overview");

    press(&mut rt, shortcut('2'));
    assert_eq!(rt.state.route, Route::Overview);
    select_for_one_frame(&mut rt, '1');

    assert!((top(&rt, "df1.n5") - left).abs() < 1.0);
    assert!(folded(&rt));
}

/// Catches a board that shows its top first and then jumps.
#[test]
fn a_lane_comes_back_at_its_position_in_the_first_frame() {
    const CARD: &str = "board-card-acme/core#151";
    let (mut rt, _rx) = open("board", 420.0, |_| {});
    let start = top(&rt, CARD);
    wheel_over(&mut rt, "lane-scroll-ready", 40.0);
    let left = top(&rt, CARD);
    assert!(left < start - 20.0, "the lane scrolls: {start} to {left}");
    primary_click(&mut rt, "nav-overview");

    press(&mut rt, shortcut('2'));
    assert_eq!(rt.state.route, Route::Overview);
    select_for_one_frame(&mut rt, '1');

    assert!((top(&rt, CARD) - left).abs() < 1.0);
}

/// Catches a second tab with the same page, and a page lost to a Command+click.
#[test]
fn a_page_has_one_tab_and_a_primary_click_leaves_the_page_on_screen() {
    const CARD: &str = "board-card-acme/core#148";
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let before = pages(&rt.state);
    click(&mut rt, "nav-board-core");
    assert_eq!(rt.state.workspace.selected_position(), 1);
    assert_eq!(pages(&rt.state), before);

    primary_click(&mut rt, CARD);
    assert_eq!(rt.state.route, board());
    let now = pages(&rt.state);
    assert_eq!(now.len(), before.len() + 1);
    assert!(matches!(now[2], Route::TaskDetail { number: 148, .. }));

    primary_click(&mut rt, CARD);
    assert_eq!(pages(&rt.state), now);
    assert_eq!(rt.state.workspace.tabs()[2].rings, 1);
    assert!(rt.live_only_warnings().is_empty());
}

/// Catches a shortcut read as a Command+click, because both hold the same key.
#[test]
fn a_shortcut_shows_the_page_that_it_opens() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    let keymap = json!({"mod+j": "nav.board:core"});
    let config = OperatorConfig {
        keymap,
        ..Default::default()
    };
    apply(&mut rt, BackendEvent::OperatorConfigLoaded(Ok(config)));

    // The window reports the held key before the letter.
    let held = |cmd| {
        PhysicalInput::Modifiers(Mods {
            cmd,
            ..Mods::default()
        })
    };
    rt.physical_input(held(true));
    press(&mut rt, shortcut('j'));
    rt.physical_input(held(false));

    assert_eq!(rt.state.route, board());
}

/// Catches an editor that shares its state with the source of a loop.
#[test]
fn an_agent_keeps_its_edits_while_the_source_of_a_loop_is_open() {
    let (mut rt, mut rx) = open("loops-drawer", 860.0, |state| {
        scene("agent-detail-unsaved", state);
    });
    let edits = rt.state.entity_editor.form_value.clone();

    click(&mut rt, "nav-loops-core");
    click(&mut rt, "drawer-actions-btn");
    click(&mut rt, "drawer-actions-menu-item-edit");
    assert!(rt.find("loop-source").is_some());
    assert_eq!(rt.state.workspace.len(), 2);
    sent(&mut rx);
    press(&mut rt, shortcut('1'));
    // Anything else that the page reads could replace the edits.
    let reads: Vec<_> = sent(&mut rx)
        .into_iter()
        .filter(|cmd| !matches!(cmd, AppCommand::SaveWorkspace(_)))
        .collect();
    assert!(
        matches!(reads[..], [AppCommand::EnterConfigSection { .. }]),
        "{} commands",
        reads.len()
    );

    assert_eq!(rt.state.route, coding_agent());
    assert_eq!(rt.state.entity_editor.form_value, edits);
    assert!(on_screen(&rt, "Ship small, reviewed changes."));
    assert!(rt.state.tab_unsaved(rt.state.workspace.selected()));
}

/// Catches a refused save that is reported on the wrong page, or that drops the edits.
#[test]
fn a_save_refused_behind_another_tab_shows_in_its_own() {
    const REFUSAL: &str = "The disk of the instance is full";
    let (mut rt, _rx) = open("agent-detail-unsaved", 860.0, |_| {});
    click(&mut rt, "entity-save-agent-coding-agent");
    let save = rt.state.entity_editor.save_id.clone();
    assert!(save.is_some());
    click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [coding_agent(), Route::Overview]);

    apply(
        &mut rt,
        BackendEvent::ConfigurationEntitySaved {
            kind: "agent".to_owned(),
            identifier: "coding-agent".to_owned(),
            save,
            result: Err(ConfigurationWriteError::Other {
                status: Some(500),
                code: None,
                message: REFUSAL.to_owned(),
            }),
        },
    );
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, shortcut('1'));
    // The toast with the same text leaves.
    rt.frame(60.0);
    settle(&mut rt);

    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let shown = shown.filter(|e| e.text.as_ref().is_some_and(|text| text.contains(REFUSAL)));
    let paths: Vec<_> = shown.map(|e| e.path).collect();
    assert!(
        paths[..].iter().any(|path| path.contains("coding-agent")),
        "{paths:?}"
    );
    assert!(on_screen(&rt, "Ship small, reviewed changes."));
}

/// Catches a key that closes the window, or a tab behind a dialog.
#[test]
fn the_close_key_waits_for_a_dialog_and_leaves_the_last_tab_to_the_window() {
    let takes = |rt: &mut Runtime<AppState>| {
        let mut taken = false;
        rt.update(|state, tx| taken = on_key(state, &shortcut('w'), tx));
        settle(rt);
        taken
    };
    let (mut rt, _rx) = open("tabs-unsaved", 860.0, |_| {});
    press(&mut rt, shortcut('1'));
    press(&mut rt, shortcut('w'));
    assert!(rt.find("leave-guard-stay-btn").is_some());
    assert!(takes(&mut rt));
    assert_eq!(rt.state.workspace.len(), 2);
    assert!(rt.find("leave-guard-stay-btn").is_some());

    let (mut rt, _rx) = open("tabs-one", 860.0, |_| {});
    assert!(!takes(&mut rt));
    assert_eq!(rt.state.workspace.len(), 1);
}

/// Catches edits lost with their tab.
#[test]
fn closing_a_tab_with_unsaved_edits_asks_first() {
    let (mut rt, _rx) = open("tabs-unsaved", 860.0, |_| {});
    assert_eq!(rt.state.route, Route::Overview);
    let agent = rt.state.workspace.tabs()[0].id;
    let close = |rt: &mut Runtime<AppState>| {
        rt.update(|state, tx| {
            state.run_command(crate::commands::ids::TAB_CLOSE.on("1"), tx);
        });
        settle(rt);
    };

    close(&mut rt);
    assert!(on_screen(&rt, "Discard unsaved changes?"));
    click(&mut rt, "leave-guard-stay-btn");
    assert_eq!(rt.state.workspace.selected(), agent);
    assert!(rt.state.entity_editor.dirty);

    close(&mut rt);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(pages(&rt.state), [Route::Overview]);
    assert!(!rt.state.entity_editor.dirty);
}

/// Catches closed tabs that come back in the wrong order, or at the end of the strip.
#[test]
fn closed_tabs_come_back_one_by_one_at_their_places() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let before = pages(&rt.state);
    press(&mut rt, shortcut('2'));
    press(&mut rt, shortcut('w'));
    press(&mut rt, shortcut('1'));
    press(&mut rt, shortcut('w'));
    assert_eq!(pages(&rt.state), before[2..]);

    press(&mut rt, shifted('t'));
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, shifted('t'));
    assert_eq!(rt.state.route, board());
    assert_eq!(pages(&rt.state), before);
}

fn connection(id: &str) -> SavedConnection {
    SavedConnection {
        id: id.to_owned(),
        name: id.to_owned(),
        kind: ConnectionKind::Local {
            instance_dir: "/Users/operator/usine-factory".into(),
        },
        last_used_at: None,
        computer: None,
    }
}

/// What the app reads when it starts on the connection `id`.
fn start(rt: &mut Runtime<AppState>, id: &str, memory: WorkspaceMemory) {
    connect(rt, id, memory);
    read_overview(rt);
}

fn read_overview(rt: &mut Runtime<AppState>) {
    let overview = rt.state.overview.clone().expect("an Overview");
    assert!(matches!(overview, FactoryOverview::Ready { .. }));
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::OverviewLoaded(overview), tx));
    rt.frame(FRAME);
}

/// What the app reads before the server answers.
fn connect(rt: &mut Runtime<AppState>, id: &str, memory: WorkspaceMemory) {
    connect_with(rt, id, memory, None);
}

/// [`connect`] with the comments on diff lines from the disk.
fn connect_with(
    rt: &mut Runtime<AppState>,
    id: &str,
    memory: WorkspaceMemory,
    review_comments: Option<ReviewComments>,
) {
    for event in [
        BackendEvent::ConnectionsUpdated {
            connections: vec![connection("one"), connection("two")],
            active_connection_id: Some(id.to_owned()),
            running_connection_id: Some(id.to_owned()),
            keychain_status: rt.state.keychain_status.clone(),
        },
        BackendEvent::PreferencesLoaded {
            workspace: memory,
            folded_lanes: Default::default(),
            folded_sidebar: Default::default(),
            reader: Default::default(),
            review_comments,
        },
    ] {
        rt.update(|state, tx| state.apply_backend_event(event, tx));
    }
    rt.frame(FRAME);
}

/// Saves the tabs now, as a connection switch does.
fn saved(rt: &mut Runtime<AppState>, rx: &mut UnboundedReceiver<AppCommand>) -> WorkspaceMemory {
    rt.state.save_workspace();
    saves(rx).pop().expect("saved tabs")
}

/// Every write of the saved tabs since the last call.
fn saves(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<WorkspaceMemory> {
    let sent = sent(rx).into_iter();
    sent.filter_map(|command| match command {
        AppCommand::SaveWorkspace(memory) => Some(memory),
        _ => None,
    })
    .collect()
}

/// Catches the tabs of one instance on another, and one unknown page that costs every tab.
#[test]
fn tabs_and_positions_come_back_for_their_own_connection() {
    const CARD: &str = "board-card-acme/core#151";
    let (mut rt, mut rx) = open("board", 420.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    settle(&mut rt);
    primary_click(&mut rt, "nav-overview");
    wheel_over(&mut rt, "lane-scroll-ready", 40.0);
    let left = top(&rt, CARD);
    let mut memory = saved(&mut rt, &mut rx);
    let pane = &memory.get("one").expect("the tabs").panes[0];
    let mut tabs = pane.tabs.clone();
    tabs.insert(1, json!({"title": "Later", "visits": [{"page": "later"}]}));
    let with_unknown = SavedWorkspace::new(SavedPane { selected: 0, tabs }, Vec::new());
    memory.remember("one".to_owned(), with_unknown, chrono::Utc::now());

    let overview = |state: &mut AppState| state.route = Route::Overview;
    let (mut rt, _rx) = open("board", 420.0, overview);
    start(&mut rt, "one", memory.clone());
    assert_eq!(pages(&rt.state), [board(), Route::Overview]);
    assert_eq!(rt.state.route, board());
    assert!((top(&rt, CARD) - left).abs() < 1.0);

    let (mut rt, _rx) = open("board", 420.0, overview);
    start(&mut rt, "two", memory);
    assert_eq!(pages(&rt.state), [Route::Overview]);
}

/// Catches a message field that takes the key for its text cursor.
#[test]
fn the_next_tab_key_works_in_a_message_field() {
    let (mut rt, _rx) = open("conversations", 860.0, |_| {});
    primary_click(&mut rt, "nav-overview");
    click(&mut rt, "conv-composer-input");
    rt.paste("Two words");
    settle(&mut rt);
    let focused = rt
        .elements()
        .into_iter()
        .any(|e| e.focused && e.path.contains("conv-composer-input"));
    assert!(focused);

    press(
        &mut rt,
        KeyEvent {
            key: Key::Right,
            mods: Mods {
                cmd: true,
                alt: true,
                ..Mods::default()
            },
        },
    );

    assert_eq!(rt.state.route, Route::Overview);
}

fn breadcrumbs(rt: &Runtime<AppState>) -> Vec<(String, [f32; 4])> {
    let row = rt.elements().into_iter();
    row.filter(|e| !e.exiting && e.path.contains("/breadcrumbs/"))
        .filter_map(|e| Some((e.text?, e.rect)))
        .collect()
}

/// Catches a path that forgets the agent of a history, and a row that scrolls away with the page.
#[test]
fn the_breadcrumbs_of_a_history_keep_its_agent() {
    let (mut rt, mut rx) = open("tabs-breadcrumbs", 480.0, |_| {});
    let overview = |state: &mut AppState| {
        scene("history", state);
        state.route = Route::Overview;
        state.history_ui.kind_filter = None;
        state.history_ui.identifier_filter = TextEdit::default();
    };
    start(&mut rt, "one", WorkspaceMemory::default());
    settle(&mut rt);
    let path = breadcrumbs(&rt);
    let names: Vec<_> = path.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["Agents", "coding-agent"]);

    let day = top(&rt, "history-day-1-Yesterday");
    wheel_over(&mut rt, "history-scroll-instance", 60.0);
    assert!(top(&rt, "history-day-1-Yesterday") < day - 30.0);
    assert_eq!(breadcrumbs(&rt), path);

    press(&mut rt, shortcut('1'));
    assert_ne!(breadcrumbs(&rt), path);
    press(&mut rt, shortcut('3'));
    assert_eq!(breadcrumbs(&rt), path);

    let memory = saved(&mut rt, &mut rx);
    let (mut rt, _rx) = open("tabs-breadcrumbs", 480.0, overview);
    rt.state.workspace = Default::default();
    start(&mut rt, "one", memory);
    settle(&mut rt);
    assert_eq!(rt.state.route, Route::InstanceHistory);
    assert_eq!(breadcrumbs(&rt), path);

    let (_, [x, y, width, height]) = path
        .iter()
        .find(|(name, _)| name == "coding-agent")
        .expect("the agent");
    let (x, y) = (x + width / 2.0, y + height / 2.0);
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert_eq!(rt.state.route, coding_agent());
}

/// Catches a choice after **New tab** that replaces the page on screen, and an Escape that leaves
/// an empty tab.
#[test]
fn a_page_chosen_after_new_tab_opens_in_one() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    press(&mut rt, shortcut('t'));
    press(&mut rt, KeyEvent::from(Key::Escape));
    assert_eq!(pages(&rt.state), [Route::Overview]);

    press(&mut rt, shortcut('t'));
    rt.paste("core · board");
    settle(&mut rt);
    press(&mut rt, KeyEvent::from(Key::Enter));

    assert_eq!(pages(&rt.state), [Route::Overview, board()]);
    assert_eq!(rt.state.route, board());
}

/// Catches a middle click that opens a page in the temporary tab, or that leaves it behind.
#[test]
fn a_middle_click_opens_and_selects_a_normal_tab() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    middle_click(&mut rt, "nav-run-run-142");
    middle_click(&mut rt, "nav-board-core");

    let run = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-142".to_owned(),
    };
    assert_eq!(pages(&rt.state), [Route::Overview, run, board()]);
    assert_eq!(rt.state.route, board());
    assert!(!rt.state.workspace.tabs().iter().any(Tab::is_temporary));
}

/// Catches a dropped tab that lands beside the gap that the strip showed.
#[test]
fn a_dragged_tab_lands_where_it_is_dropped() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let mut expected = pages(&rt.state);
    let key = |rt: &Runtime<AppState>, place: usize| {
        let tab = rt.state.workspace.tab_at(place).expect("a tab");
        format!("t-{tab}")
    };
    let (first, third) = (key(&rt, 0), key(&rt, 2));
    let (x, y) = rt.find(&first).expect("the first tab");
    let (to, _) = rt.find(&third).expect("the third tab");
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    for step in 1..=10_u8 {
        rt.pointer_move(x + (to - x) * f32::from(step) / 10.0, y);
        rt.frame(FRAME);
    }
    rt.pointer_up(to, y);
    settle(&mut rt);

    let moved = expected.remove(0);
    expected.insert(2, moved);
    assert_eq!(pages(&rt.state), expected);
}

/// Catches an entry that does nothing: a way to close the only tab, or the tabs after the last one.
#[test]
fn the_menu_of_a_tab_offers_what_it_can_do() {
    let cases: [(&str, usize, &[&str]); 4] = [
        ("tabs-one", 0, &["Pin", "Copy link"]),
        (
            "tabs",
            0,
            &[
                "Close",
                "Close others",
                "Close to the right",
                "Pin",
                "Copy link",
            ],
        ),
        ("tabs", 4, &["Close", "Close others", "Pin", "Copy link"]),
        (
            "tabs-temporary",
            2,
            &[
                "Close",
                "Close others",
                "Close to the right",
                "Keep open",
                "Pin",
                "Copy link",
            ],
        ),
    ];
    for (scene, at, expected) in cases {
        let (mut rt, _rx) = open(scene, 860.0, |state| state.workspace.menu = None);
        let tab = rt.state.workspace.tab_at(at).expect("a tab");
        secondary_click(&mut rt, &tab_key(tab));
        let entries = rt.elements().into_iter().filter(|e| e.role == "menuitem");
        let labels: Vec<_> = entries.filter_map(|e| e.label).collect();
        assert_eq!(labels, expected, "{scene}, {at}");
    }
}

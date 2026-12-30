//! The window while tabs are off, as they are by default.

use serde_json::Value;
use usine_rune_core::api::types::ConversationView;
use usine_rune_core::commands::ConversationCreateOrigin;
use usine_rune_core::config::{Experimental, TABS};
use usine_rune_core::plugins::PluginFiles;

use super::setup::needs_setup;
use super::*;
use crate::commands::Section;
use crate::ui::shell::tabs::STRIP;

const SWITCH: &str = "experimental-tabs";
const ASKS: &str = "Discard unsaved changes?";

/// The window as it is without anything in `config.json`.
pub(super) fn open_off(scene: &str, height: f32, mutate: impl FnOnce(&mut AppState)) -> Window {
    mount_scene(scene, (1360.0, height), mutate)
}

/// What the switch in **Settings** saved, from the last call on.
fn switched(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<bool> {
    let sent = sent(rx).into_iter();
    sent.filter_map(|command| match command {
        AppCommand::SetExperimental { flag, on } if flag == TABS => Some(on),
        _ => None,
    })
    .collect()
}

fn edited(on: bool) -> BackendEvent {
    edited_beside(on, json!({}))
}

/// An edit of the tabs feature in a file with this `keymap`.
fn edited_beside(on: bool, keymap: Value) -> BackendEvent {
    let mut flags = Experimental::default();
    flags.set(TABS, on);
    BackendEvent::ExperimentalLoaded { flags, keymap }
}

fn has_strip(rt: &Runtime<AppState>) -> bool {
    rt.find(STRIP).is_some() || rt.find("tab-new").is_some()
}

fn bound(keymap: Value) -> BackendEvent {
    BackendEvent::OperatorConfigLoaded(Ok(OperatorConfig {
        keymap,
        ..OperatorConfig::default()
    }))
}

/// Presses a key as the window reports it. Returns whether the app took it.
fn takes(rt: &mut Runtime<AppState>, ev: &KeyEvent) -> bool {
    let mut taken = false;
    rt.update(|state, tx| taken = on_key(state, ev, tx));
    settle(rt);
    taken
}

/// Catches a strip that shows without the flag, and a page that opens beside the one on screen, or
/// not at all, on a click for a tab.
#[test]
fn every_click_on_a_page_replaces_the_one_on_screen() {
    let task = |number| Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number,
    };
    let cases = [
        ("tasks", "task-row-acme/core#142", task(142)),
        ("board", "board-card-acme/core#148", task(148)),
        ("overview", "nav-board-core", board()),
        ("sidebar-conversation-menu", "open", Route::Conversations),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-tokens",
            Route::Tokens,
        ),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-settings",
            Route::AppSettings,
        ),
    ];
    for (scene, key, page) in cases {
        for open_page in [click, primary_click, middle_click] {
            let (mut rt, _rx) = open_off(scene, 860.0, |_| {});
            assert!(!has_strip(&rt), "{scene}");
            open_page(&mut rt, key);
            assert_eq!(pages(&rt.state), std::slice::from_ref(&page), "{key}");
            assert_eq!(rt.state.route, page, "{key}");
            assert!(!has_strip(&rt), "{key}");
        }
    }
}

/// Catches a middle button that moves a card of the board to another lane.
#[test]
fn a_middle_drag_leaves_a_card_in_its_lane() {
    const CARD: &str = "board-card-acme/core#148";
    let (mut rt, _rx) = open_off("board", 860.0, |_| {});
    let (x, y) = rt.find(CARD).expect("the card");
    rt.pointer_move(x, y);
    rt.button_down(x, y, PointerButton::Middle);
    rt.pointer_move(x + 300.0, y);
    settle(&mut rt);
    let drag = rt.state.board_ui.drag.as_ref();
    assert!(drag.is_none_or(|drag| !drag.active));
    rt.button_up(x + 300.0, y, PointerButton::Middle);
    settle(&mut rt);
    assert!(rt.state.board_ui.drag.is_none());
    assert_eq!(rt.state.route, board());
}

/// Catches a run of a list that opens its page, where a click opens the drawer.
#[test]
fn every_click_on_a_run_of_a_list_opens_the_drawer() {
    for open_run in [click, primary_click, middle_click] {
        let (mut rt, _rx) = open_off("overview", 2000.0, |_| {});
        let before = pages(&rt.state);
        open_run(&mut rt, "running-run-142");
        let drawer = rt.state.run_drawer.as_ref();
        assert_eq!(drawer.map(|drawer| drawer.run_id.as_str()), Some("run-142"));
        assert_eq!(pages(&rt.state), before);
    }
}

/// Catches a command on tabs that a key still runs, that takes a default key from the system, or
/// that is refused without a reason.
#[test]
fn a_key_for_a_tab_is_refused_and_the_default_keys_are_free() {
    let (mut rt, _rx) = open_off("overview", 860.0, |_| {});
    let bracket = |c: char| KeyEvent {
        key: Key::Text(c.to_string()),
        mods: Mods {
            cmd: true,
            shift: true,
            ..Mods::default()
        },
    };
    let arrow = |key| KeyEvent {
        key,
        mods: Mods {
            cmd: true,
            alt: true,
            ..Mods::default()
        },
    };
    let mut keys = vec![shortcut('t'), shortcut('w'), shifted('t')];
    keys.extend(('1'..='9').map(shortcut));
    keys.extend([bracket(']'), bracket('[')]);
    keys.extend([arrow(Key::Left), arrow(Key::Right)]);
    for key in keys {
        assert!(!takes(&mut rt, &key), "{key:?}");
    }

    let keymap = json!({"mod+j": "tab.new"});
    apply(&mut rt, bound(keymap.clone()));
    rt.update(|state, tx| state.report_unknown_ids(tx));
    assert!(rt.state.has_error_toast("\"mod+j\" (Tabs are off)"));
    assert!(!takes(&mut rt, &shortcut('j')));
    assert!(!rt.state.palette_open);
    for call in ["tab.open:nav.board:core", "tab.select:1"] {
        rt.update(|state, tx| assert!(!state.run_command(call, tx), "{call}"));
    }
    assert_eq!(rt.state.route, Route::Overview);

    // The same entry works as soon as tabs are on.
    apply(&mut rt, edited_beside(true, keymap));
    assert!(takes(&mut rt, &shortcut('j')));
    assert!(rt.state.palette_open);
}

/// Catches a key of the operator that stops without a word when tabs are turned off, by the switch,
/// after its question, or in the file, and a notice about a key that still works or never did.
#[test]
fn turning_tabs_off_names_the_keys_that_stop() {
    const NOTICE: &str = "Skipped in the config.json keymap: \"mod+j\" (Tabs are off).";
    let keymap = json!({"mod+j": "tab.new", "mod+u": "nav.board:core", "mod+i": "unknown.run"});
    let start = |scene: &str| {
        let (mut rt, rx) = open(scene, 860.0, |state| state.desktop_plugins.settle());
        apply(&mut rt, bound(keymap.clone()));
        press(&mut rt, shortcut('j'));
        assert!(rt.state.palette_open);
        press(&mut rt, Key::Escape.into());
        assert!(rt.state.has_error_toast("\"mod+i\""));
        assert!(!rt.state.has_error_toast("\"mod+j\""));
        (rt, rx)
    };
    let stopped = |rt: &mut Runtime<AppState>| {
        assert!(rt.state.has_error_toast(NOTICE));
        assert!(!takes(rt, &shortcut('j')));
        assert!(!rt.state.palette_open);
    };

    let (mut rt, _rx) = start("overview");
    run(&mut rt, "experimental.toggle:tabs");
    stopped(&mut rt);

    let (mut rt, _rx) = start("overview");
    apply(&mut rt, edited_beside(false, keymap.clone()));
    stopped(&mut rt);

    let (mut rt, _rx) = start("tabs-unsaved");
    press(&mut rt, shortcut('2'));
    run(&mut rt, "experimental.toggle:tabs");
    assert!(on_screen(&rt, ASKS));
    assert!(!rt.state.has_error_toast(NOTICE));
    click(&mut rt, "leave-guard-discard-btn");
    stopped(&mut rt);
}

/// Catches a notice about a key that works, because the edit that turned tabs off also gave it
/// another command.
#[test]
fn an_edit_that_binds_the_key_of_a_tab_again_names_no_key() {
    for scene in ["overview", "tabs-unsaved"] {
        let (mut rt, _rx) = open(scene, 860.0, |state| state.desktop_plugins.settle());
        apply(&mut rt, bound(json!({"mod+j": "tab.new"})));
        if scene == "tabs-unsaved" {
            press(&mut rt, shortcut('2'));
        }
        let keymap = json!({"mod+j": "nav.board:core"});
        apply(&mut rt, edited_beside(false, keymap.clone()));
        apply(&mut rt, bound(keymap));
        if scene == "tabs-unsaved" {
            click(&mut rt, "leave-guard-discard-btn");
        }
        assert!(!has_strip(&rt), "{scene}");
        assert!(!rt.state.has_error_toast("Skipped"), "{scene}");
        assert!(takes(&mut rt, &shortcut('j')), "{scene}");
        assert_eq!(rt.state.route, board(), "{scene}");
    }
}

/// Catches a notice about the key of a tab that comes before the scripts have registered their
/// commands, and one that never comes.
#[test]
fn the_notice_about_a_key_waits_for_the_scripts() {
    const KEY: &str = "\"mod+j\" (Tabs are off)";
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    apply(&mut rt, bound(json!({"mod+j": "tab.new"})));
    run(&mut rt, "experimental.toggle:tabs");
    assert!(!rt.state.has_error_toast(KEY));

    let files = PluginFiles {
        complete: true,
        ..PluginFiles::default()
    };
    apply(&mut rt, BackendEvent::PluginFilesLoaded(files));
    assert!(rt.state.has_error_toast(KEY));
}

/// Catches a palette that offers tabs, or that opens a page in one.
#[test]
fn the_palette_has_no_tabs_and_opens_every_page_in_place() {
    let (mut rt, _rx) = open_off("overview", 860.0, |_| {});
    let entries = rt.state.commands.entries(&rt.state);
    assert!(entries.iter().all(|entry| entry.section != Section::Tabs));
    let calls = entries.iter().filter_map(|entry| entry.call.as_ref());
    let calls: Vec<_> = calls.map(ToString::to_string).collect();
    assert!(
        !calls.iter().any(|call| call.starts_with("tab.")),
        "{calls:?}"
    );
    press(&mut rt, shortcut('k'));
    assert!(on_screen(&rt, Section::Destinations.title()));
    assert!(!on_screen(&rt, Section::Tabs.title()));

    let enter = KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    };
    rt.paste("core · board");
    settle(&mut rt);
    press(&mut rt, enter);
    assert_eq!(pages(&rt.state), [board()]);
    assert!(!rt.state.palette_open);

    let (mut rt, _rx) = open_off("overview", 860.0, |_| {});
    press(&mut rt, shortcut('k'));
    rt.paste("core · board");
    settle(&mut rt);
    let rows = rt.elements().into_iter().filter(|e| !e.exiting);
    let row = rows
        .filter(|e| e.path.contains("/palette-row-0/"))
        .find_map(|e| e.key.filter(|_| e.role == "button"))
        .expect("a row");
    middle_click(&mut rt, &row);
    assert_eq!(pages(&rt.state), [board()]);
    assert!(!rt.state.palette_open);
}

/// Catches a menu that offers a tab.
#[test]
fn the_menu_of_a_conversation_offers_no_tab() {
    let (rt, _rx) = open_off("sidebar-conversation-menu", 860.0, |_| {});
    assert!(rt.find("open").is_some());
    assert!(rt.find("open-in-new-tab").is_none());
}

/// Catches edits that are lost with their page, from a click and from an answer of the server that
/// opens a page by itself.
#[test]
fn a_page_with_unsaved_changes_asks_before_another_replaces_it() {
    for open_page in [click, primary_click, middle_click] {
        let (mut rt, _rx) = open_off("agent-detail-unsaved", 860.0, |_| {});
        open_page(&mut rt, "nav-overview");
        assert!(on_screen(&rt, ASKS));
        assert_eq!(rt.state.route, coding_agent());
        click(&mut rt, "leave-guard-stay-btn");
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(pages(&rt.state), [coding_agent()]);

        open_page(&mut rt, "nav-overview");
        click(&mut rt, "leave-guard-discard-btn");
        assert_eq!(pages(&rt.state), [Route::Overview]);
        assert!(!rt.state.entity_editor.dirty);
    }

    let (mut rt, _rx) = open_off("agent-detail-unsaved", 860.0, |_| {});
    let mut conversations = AppState::new("/tmp/usine-conversation-test".into(), None);
    scene("conversations", &mut conversations);
    let conversation: ConversationView = conversations.active_conversation.expect("one");
    let id = conversation.conversation.id.clone();
    let origin = ConversationCreateOrigin::RunDrawer;
    apply(
        &mut rt,
        BackendEvent::ConversationCreated {
            conversation,
            origin,
        },
    );
    assert!(on_screen(&rt, ASKS));
    assert_eq!(rt.state.route, coding_agent());
    assert!(rt.state.entity_editor.dirty);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(rt.state.route, Route::Conversations);
    assert_eq!(rt.state.page_conversation(), Some(id.as_str()));
}

/// Catches a new entity whose name is lost without a question, one that asks before anything is
/// typed, and a **Discard** that keeps the name.
#[test]
fn a_new_project_with_a_name_asks_before_another_page_replaces_it() {
    let (mut rt, _rx) = open_off("project-settings", 860.0, |_| {});
    run(&mut rt, "project.new");
    click(&mut rt, "nav-overview");
    assert_eq!(rt.state.route, Route::Overview);

    let name = |rt: &Runtime<AppState>| rt.state.entity_editor.create_name_input.text.clone();
    let type_name = |rt: &mut Runtime<AppState>| {
        run(rt, "project.new");
        click(rt, "create-entity-name-project");
        rt.paste("widget");
        settle(rt);
    };
    type_name(&mut rt);
    for open_page in [click, primary_click, middle_click] {
        open_page(&mut rt, "nav-board-core");
        assert!(on_screen(&rt, ASKS));
        click(&mut rt, "leave-guard-stay-btn");
        assert_eq!(rt.state.route, Route::NewProject);
        assert_eq!(name(&rt), "widget");
    }
    click(&mut rt, "nav-board-core");
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(pages(&rt.state), [board()]);
    run(&mut rt, "project.new");
    assert_eq!(name(&rt), "");

    // **Cancel** is an answer already.
    type_name(&mut rt);
    click(&mut rt, "create-entity-cancel-project");
    assert!(!on_screen(&rt, ASKS));
    assert_eq!(rt.state.route, Route::Overview);
}

/// Catches a path that stays over the page, that covers the other controls of the top bar, or that
/// isn't back over the page once tabs are on.
#[test]
fn the_breadcrumb_is_at_the_left_of_the_top_bar() {
    for (scene, last, above) in [
        ("task", "Issue #142", true),
        ("overview", "Overview", false),
    ] {
        let (mut rt, _rx) = open_off(scene, 860.0, |_| {});
        let trail = |rt: &Runtime<AppState>| {
            let elements = rt.elements().into_iter().filter(|e| !e.exiting);
            elements
                .filter(|e| e.path.contains("breadcrumbs-") && e.text.as_deref() == Some(last))
                .map(|e| (e.path.contains("/toolbar/"), e.rect))
                .collect::<Vec<_>>()
        };
        let [(in_bar, [x, y, width, height])] = trail(&rt)[..] else {
            panic!("one trail in {scene}, not {:?}", trail(&rt));
        };
        assert!(in_bar, "{scene}");
        assert!(rt.find("breadcrumbs").is_none(), "{scene}");
        let search = rt.presented("toolbar-palette").expect("search").0;
        assert!(x + width < search[0], "{scene}");
        let middle = search[1] + search[3] / 2.0;
        assert!(y < middle && middle < y + height, "{scene}");

        apply(&mut rt, edited(true));
        assert!(trail(&rt).is_empty(), "{scene}: the tab names the page");
        assert_eq!(rt.find("breadcrumbs").is_some(), above, "{scene}");
    }

    let (mut rt, _rx) = open_off("tasks", 860.0, |_| {});
    let elements = rt.elements().into_iter();
    let mut links = elements.filter(|e| e.role == "button" && e.path.contains("breadcrumbs-"));
    let project = links.next().expect("the project");
    rt.click(&project.path);
    settle(&mut rt);
    assert_eq!(pages(&rt.state), [board()]);
}

/// Catches a switch that needs a restart, that isn't saved, or that drops the page on screen, and
/// closed tabs that come back.
#[test]
fn the_switch_shows_and_removes_the_strip_at_once() {
    let (mut rt, mut rx) = open_off("app-settings", 860.0, |_| {});
    let last = |rt: &Runtime<AppState>| {
        let controls = ["toolbar-palette", "toolbar-refresh"];
        controls.map(|key| rt.presented(key).expect("a control").0)
    };
    let before = last(&rt);
    assert!(!has_strip(&rt));
    click(&mut rt, SWITCH);
    assert!(has_strip(&rt));
    assert_eq!(last(&rt), before, "the other controls stay where they are");
    assert_eq!(switched(&mut rx), [true]);

    primary_click(&mut rt, "nav-board-core");
    primary_click(&mut rt, "nav-tasks-core");
    press(&mut rt, shortcut('w'));
    press(&mut rt, shortcut('2'));
    assert_eq!(rt.state.workspace.len(), 2);
    assert!(rt.state.workspace.has_closed());

    press(&mut rt, shortcut(','));
    click(&mut rt, SWITCH);
    assert_eq!(switched(&mut rx), [false]);
    assert!(!has_strip(&rt));
    assert_eq!(pages(&rt.state), [Route::AppSettings]);
    click(&mut rt, SWITCH);
    assert_eq!(pages(&rt.state), [Route::AppSettings]);
    assert!(!rt.state.workspace.has_closed());
}

/// Catches edits that are lost when tabs are turned off, a **Keep editing** that turns them off
/// all the same, and a question about the page that stays.
#[test]
fn turning_tabs_off_asks_about_the_edits_of_another_tab() {
    let (mut rt, mut rx) = open("tabs-unsaved", 860.0, |_| {});
    press(&mut rt, shortcut(','));
    let before = pages(&rt.state);
    click(&mut rt, SWITCH);
    assert!(on_screen(&rt, ASKS));
    click(&mut rt, "leave-guard-stay-btn");
    assert!(switched(&mut rx).is_empty());
    assert!(has_strip(&rt));
    assert_eq!(pages(&rt.state), before);
    assert_eq!(rt.state.route, coding_agent());
    assert!(rt.state.entity_editor.dirty);

    press(&mut rt, shortcut(','));
    click(&mut rt, SWITCH);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(switched(&mut rx), [false]);
    assert!(!has_strip(&rt));
    assert_eq!(pages(&rt.state), [Route::AppSettings]);
    assert!(!rt.state.entity_editor.dirty);

    let (mut rt, mut rx) = open("tabs-unsaved", 860.0, |_| {});
    press(&mut rt, shortcut('1'));
    run(&mut rt, "experimental.toggle:tabs");
    assert_eq!(switched(&mut rx), [false]);
    assert_eq!(pages(&rt.state), [coding_agent()]);
    assert!(rt.state.entity_editor.dirty);
}

/// Catches an edit of `config.json` that has no effect or drops edits, a file that says something
/// else than the switch, and one that the app writes for no reason.
#[test]
fn an_edit_of_the_file_does_what_the_switch_does() {
    let (mut rt, mut rx) = open_off("overview", 860.0, |_| {});
    apply(&mut rt, edited(true));
    assert!(has_strip(&rt));
    primary_click(&mut rt, "nav-board-core");
    apply(&mut rt, edited(false));
    assert!(!has_strip(&rt));
    assert_eq!(pages(&rt.state), [Route::Overview]);
    assert!(switched(&mut rx).is_empty());

    let (mut rt, mut rx) = open("tabs-unsaved", 860.0, |_| {});
    apply(&mut rt, edited(false));
    assert!(on_screen(&rt, ASKS));
    assert!(has_strip(&rt));
    apply(&mut rt, edited(true));
    assert!(!on_screen(&rt, ASKS));
    apply(&mut rt, edited(false));
    click(&mut rt, "leave-guard-stay-btn");
    assert_eq!(switched(&mut rx), [true]);
    assert!(rt.state.entity_editor.dirty);

    press(&mut rt, shortcut('2'));
    apply(&mut rt, edited(false));
    click(&mut rt, "leave-guard-discard-btn");
    assert!(switched(&mut rx).is_empty());
    assert!(!has_strip(&rt));
}

/// Catches a launch that opens Overview, or all the tabs, in place of the page that was selected.
#[test]
fn the_page_that_was_selected_opens_at_launch() {
    let page = |value| json!({"title": "", "visits": [value]});
    let tabs = vec![
        page(json!({"page": "overview"})),
        page(json!({"page": "board", "project": "core"})),
        page(json!({"page": "tasks", "project": "core"})),
    ];
    let closed = vec![page(json!({"page": "agents"}))];
    let saved_tabs = SavedWorkspace::new(SavedPane { selected: 1, tabs }, closed);
    let mut memory = WorkspaceMemory::default();
    memory.remember("one".to_owned(), saved_tabs, chrono::Utc::now());

    let (mut rt, mut rx) = open_off("board", 860.0, |state| state.route = Route::Overview);
    start(&mut rt, "one", memory);
    settle(&mut rt);
    assert_eq!(pages(&rt.state), [board()]);
    assert_eq!(rt.state.route, board());

    apply(&mut rt, edited(true));
    assert_eq!(pages(&rt.state), [board()]);
    assert!(!rt.state.workspace.has_closed());
    let memory = saved(&mut rt, &mut rx);
    assert_eq!(memory.get("one").expect("the page").panes[0].tabs.len(), 1);
}

fn read_again(rt: &Runtime<AppState>) -> BackendEvent {
    BackendEvent::OverviewLoaded(rt.state.overview.clone().expect("an Overview"))
}

/// Catches a page or its edits that a setup takes away, and two pages after it.
#[test]
fn one_page_returns_after_the_setup() {
    const EDITED: &str = "agent-detail-unsaved";
    for (scene, opened, after) in [
        ("board", None, board()),
        ("board", Some("nav.overview"), Route::Overview),
        (EDITED, None, coding_agent()),
        (EDITED, Some("nav.overview"), coding_agent()),
    ] {
        let (mut rt, _rx) = open_off(scene, 860.0, |_| {});
        let done = read_again(&rt);
        apply(&mut rt, needs_setup());
        assert_eq!(pages(&rt.state), [Route::Setup], "{scene}");
        assert!(!has_strip(&rt), "{scene}");
        if let Some(call) = opened {
            run(&mut rt, call);
        }
        apply(&mut rt, done);
        assert_eq!(
            pages(&rt.state),
            std::slice::from_ref(&after),
            "{scene} {opened:?}"
        );
        assert_eq!(rt.state.route, after, "{scene} {opened:?}");
        assert_eq!(rt.state.entity_editor.dirty, scene == EDITED, "{scene}");
    }
}

/// Catches edits from before the setup, or on the page that opened during it, that are lost
/// because one page has room for only one of them.
#[test]
fn two_pages_with_edits_take_turns_after_the_setup() {
    let (mut rt, _rx) = open_off("loops-drawer", 860.0, |_| {});
    let loops = rt.state.route.clone();
    click(&mut rt, "drawer-trig-without-rm-blocked");
    assert!(rt.state.loops_ui.has_unsaved_changes());
    let done = read_again(&rt);
    apply(&mut rt, needs_setup());
    run(&mut rt, "worker.open:eu-hetzner-1");
    let worker = rt.state.route.clone();
    rt.state.entity_editor.changed();
    apply(&mut rt, done);
    assert_eq!(pages(&rt.state), [worker]);
    assert!(rt.state.entity_editor.dirty);

    click(&mut rt, "nav-overview");
    assert!(on_screen(&rt, ASKS));
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(pages(&rt.state), [loops]);
    assert!(rt.state.loops_ui.has_unsaved_changes());
}

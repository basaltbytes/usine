//! The temporary tab: which clicks replace its page, and what makes it a normal tab.

use rune::PhysicalKeyCode;
use rune::login_item::LoginItemStatus;
use rune_kit::headless::select_option_key;
use usine_rune_core::api::types::{Can, ProjectCan};
use usine_rune_core::commands::ReadError;

use super::*;
use crate::state::workspace::TabKind::{self, Normal, Pinned, Temporary};
use crate::state::{OpenIn, Tab};
use crate::ui::scenes::computers::{claude, codex, on_remote, signed_out};
use crate::ui::shell::tab_switcher::{LIST, row_key};
use crate::ui::shell::tabs::STRIP;

const CARD: &str = "board-card-acme/core#148";

fn kinds(rt: &Runtime<AppState>) -> Vec<TabKind> {
    let tabs = rt.state.workspace.tabs().iter();
    tabs.map(|tab| tab.kind).collect()
}

fn tasks() -> Route {
    Route::Tasks {
        project: "core".to_owned(),
    }
}

/// The numbers of the tasks and the names of the other pages, by tab.
fn names(rt: &Runtime<AppState>) -> Vec<String> {
    let name = |page: &Route| match page {
        Route::TaskDetail { number, .. } => format!("#{number}"),
        Route::RunDetail { run_id, .. } => run_id.clone(),
        page => format!("{page:?}")
            .split([' ', '{'])
            .next()
            .unwrap_or_default()
            .to_owned(),
    };
    pages(&rt.state).iter().map(name).collect()
}

/// Overview in a normal tab, and the board in the temporary one.
fn board_in_temporary() -> Window {
    let (mut rt, rx) = open("board", 860.0, |state| state.route = Route::Overview);
    click(&mut rt, "nav-board-core");
    assert_eq!(pages(&rt.state), [Route::Overview, board()]);
    assert_eq!(kinds(&rt), [Normal, Temporary]);
    (rt, rx)
}

fn double_click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    for _ in 0..2 {
        rt.pointer_move(x, y);
        rt.button_down(x, y, PointerButton::Primary);
        rt.button_up(x, y, PointerButton::Primary);
        rt.frame(0.05);
    }
    settle(rt);
}

fn drag(rt: &mut Runtime<AppState>, from: usize, to: usize) {
    let key = |place| tab_key(rt.state.workspace.tab_at(place).expect("a tab"));
    let (x, y) = rt.find(&key(from)).expect("the dragged tab");
    let (end, _) = rt.find(&key(to)).expect("the tab at the new place");
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    for step in 1..=10_u8 {
        rt.pointer_move(x + (end - x) * f32::from(step) / 10.0, y);
        rt.frame(FRAME);
    }
    rt.pointer_up(end, y);
    settle(rt);
}

/// Presses the left Control key or lets it go, as macOS reports it.
fn control(rt: &mut Runtime<AppState>, pressed: bool) {
    let mods = Mods {
        ctrl: pressed,
        ..Mods::default()
    };
    rt.physical_input(PhysicalInput::Modifiers(mods));
    rt.physical_input(PhysicalInput::Key {
        key: PhysicalKeyCode::ControlLeft,
        mods,
        pressed,
        repeat: false,
        text: None,
        consumed_mods: Mods::default(),
    });
    rt.frame(FRAME);
}

fn control_tab(rt: &mut Runtime<AppState>, shift: bool) {
    rt.key(KeyEvent {
        key: Key::Tab,
        mods: Mods {
            ctrl: true,
            shift,
            ..Mods::default()
        },
    });
    rt.frame(FRAME);
}

/// Whether the strip draws the title of each tab in italics, and whether it calls the tab temporary
/// for a screen reader.
fn shown_as_temporary(rt: &Runtime<AppState>) -> Vec<(bool, bool)> {
    let elements = rt.elements();
    let tabs = rt.state.workspace.tabs().iter();
    let shown = |tab: &Tab| {
        let inside = format!("/{}/", tab_key(tab.id));
        let parts = || elements.iter().filter(|e| e.path.contains(&inside));
        let title = parts().find_map(|e| e.text_style.as_ref());
        let name = parts().find(|e| e.role == "tab");
        let name = name.and_then(|e| e.label.as_deref());
        (
            title.expect("a title in the tab").italic,
            name.expect("the name of the tab").ends_with(", temporary"),
        )
    };
    tabs.map(shown).collect()
}

/// Catches a temporary tab that looks like a normal one, and one that you keep and that still looks
/// temporary.
#[test]
fn only_the_temporary_tab_is_in_italics_and_called_temporary() {
    let (mut rt, _rx) = board_in_temporary();
    assert_eq!(shown_as_temporary(&rt), [(false, false), (true, true)]);
    run(&mut rt, "tab.keep");
    assert_eq!(shown_as_temporary(&rt), [(false, false); 2]);
}

/// Catches a click that replaces the page of a normal tab, one that opens a tab each time, and a
/// temporary tab that stays where it was.
#[test]
fn a_click_replaces_only_the_page_of_the_temporary_tab() {
    let (mut rt, _rx) = board_in_temporary();
    click(&mut rt, "nav-tasks-core");
    assert_eq!(pages(&rt.state), [Route::Overview, tasks()]);
    assert_eq!(kinds(&rt), [Normal, Temporary]);

    middle_click(&mut rt, "nav-loops-core");
    assert_eq!(names(&rt), ["Overview", "Tasks", "Loops"]);
    click(&mut rt, "nav-run-run-142");
    assert_eq!(names(&rt), ["Overview", "Loops", "run-142"]);
    assert_eq!(kinds(&rt), [Normal, Normal, Temporary]);

    // A page with a tab is selected there, and the temporary tab keeps its own.
    click(&mut rt, "nav-overview");
    assert_eq!(rt.state.route, Route::Overview);
    assert_eq!(names(&rt), ["Overview", "Loops", "run-142"]);
}

/// Catches a card that takes the place of the board it is on, and a click in the sidebar that
/// keeps the page before.
#[test]
fn an_item_on_the_page_of_the_temporary_tab_keeps_that_page() {
    let (mut rt, _rx) = board_in_temporary();
    click(&mut rt, CARD);
    assert_eq!(names(&rt), ["Overview", "Board", "#148"]);
    assert_eq!(kinds(&rt), [Normal, Normal, Temporary]);
    // The path over the page belongs to the page.
    click(&mut rt, "crumb-nav.tasks:core");
    assert_eq!(names(&rt), ["Overview", "Board", "#148", "Tasks"]);
    assert_eq!(kinds(&rt), [Normal, Normal, Normal, Temporary]);
}

/// Catches a second press that is dropped, and one that only counts when the first press changed
/// the page.
#[test]
fn a_double_click_opens_a_normal_tab() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    double_click(&mut rt, "nav-board-core");
    assert_eq!(pages(&rt.state), [Route::Overview, board()]);
    assert_eq!(kinds(&rt), [Normal, Normal]);

    click(&mut rt, "nav-tasks-core");
    rt.frame(1.0);
    assert_eq!(kinds(&rt), [Normal, Normal, Temporary]);
    double_click(&mut rt, "nav-tasks-core");
    assert_eq!(kinds(&rt), [Normal, Normal, Normal]);
}

/// Catches a page from the palette that the next click replaces, or that opens in place of another.
#[test]
fn the_palette_opens_pages_in_normal_tabs() {
    let (mut rt, _rx) = board_in_temporary();
    for (page, expected) in [
        ("core · all tasks", vec!["Overview", "Board", "Tasks"]),
        ("core · board", vec!["Overview", "Board", "Tasks"]),
    ] {
        press(&mut rt, shortcut('k'));
        rt.paste(page);
        settle(&mut rt);
        press(&mut rt, KeyEvent::from(Key::Enter));
        assert_eq!(names(&rt), expected);
    }
    assert_eq!(rt.state.route, board());
    assert_eq!(kinds(&rt), [Normal; 3]);
}

/// Catches Enter that does nothing on a row, or does the same as Space.
#[test]
fn space_is_a_click_and_enter_opens_a_normal_tab() {
    for (key, kind) in [(Key::Text(" ".to_owned()), Temporary), (Key::Enter, Normal)] {
        let (mut rt, _rx) = open("overview", 860.0, |_| {});
        rt.update(|_, tx| tx.focus("nav-board-core", true));
        settle(&mut rt);
        press(&mut rt, KeyEvent::from(key));
        assert_eq!(pages(&rt.state), [Route::Overview, board()]);
        assert_eq!(kinds(&rt), [Normal, kind]);
        assert_eq!(rt.state.route, board());
    }
}

/// Catches tabs that open behind in the reverse order, and a temporary tab that goes away after a
/// click with Command on its item.
#[test]
fn a_primary_click_opens_normal_tabs_in_order_and_keeps_the_temporary_one() {
    let (mut rt, _rx) = board_in_temporary();
    press(&mut rt, shortcut('1'));
    for row in ["nav-tasks-core", "nav-loops-core", "nav-board-core"] {
        primary_click(&mut rt, row);
    }
    assert_eq!(names(&rt), ["Overview", "Tasks", "Loops", "Board"]);
    assert_eq!(kinds(&rt), [Normal; 4]);
    assert_eq!(rt.state.workspace.tabs()[3].rings, 1);
    assert_eq!(rt.state.route, Route::Overview);
}

/// Catches a tab that flashes again each time that the operator leaves it.
#[test]
fn a_tab_that_flashed_is_still_after_it_was_selected() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let flashes = |rt: &Runtime<AppState>| rt.find("pulse-1").is_some();
    primary_click(&mut rt, "nav-board-core");
    assert!(flashes(&rt));
    press(&mut rt, shortcut('2'));
    press(&mut rt, shortcut('1'));
    assert!(!flashes(&rt));
}

/// Catches a way to keep the temporary tab that leaves it temporary.
#[test]
fn every_way_to_keep_the_temporary_tab_makes_it_normal() {
    type Way = fn(&mut Runtime<AppState>);
    let ways: [(&str, Way, TabKind); 6] = [
        (
            "a double click on the tab",
            |rt| {
                let tab = tab_key(rt.state.workspace.selected());
                double_click(rt, &tab);
            },
            Normal,
        ),
        (
            "Enter on the tab",
            |rt| {
                let tab = tab_key(rt.state.workspace.selected());
                rt.update(|_, tx| tx.focus(tab, true));
                settle(rt);
                press(rt, KeyEvent::from(Key::Enter));
            },
            Normal,
        ),
        (
            "Keep open",
            |rt| {
                let tab = tab_key(rt.state.workspace.selected());
                secondary_click(rt, &tab);
                click(rt, "keep-open");
            },
            Normal,
        ),
        (
            "Pin",
            |rt| {
                let tab = tab_key(rt.state.workspace.selected());
                secondary_click(rt, &tab);
                click(rt, "pin");
            },
            Pinned,
        ),
        ("a drag", |rt| drag(rt, 1, 0), Normal),
        (
            "a new issue on the board",
            |rt| {
                let project = rt.state.projects.get_mut("core").expect("the project");
                project.repositories.push("acme/web".to_owned());
                project.can = Some(ProjectCan {
                    create_issue: Can::allowed(),
                    ..ProjectCan::default()
                });
                rt.invalidate();
                rt.frame(FRAME);
                click(rt, "board-new-issue");
                click(rt, "issue-title");
                rt.paste("Something is wrong");
                settle(rt);
            },
            Normal,
        ),
    ];
    for (way, keep, kind) in ways {
        let (mut rt, _rx) = board_in_temporary();
        rt.frame(1.0);
        keep(&mut rt);
        let tabs = rt.state.workspace.tabs();
        let shown = tabs
            .iter()
            .find(|tab| tab.id == rt.state.workspace.selected());
        assert_eq!(shown.expect("the tab").kind, kind, "{way}");
    }
}

/// Catches text that is lost with the page of the temporary tab, and a draft from before that
/// keeps every conversation it is in.
#[test]
fn typing_on_the_page_keeps_the_temporary_tab() {
    let (mut rt, _rx) = open("conversations", 860.0, |state| {
        state.route = Route::Overview;
    });
    click(&mut rt, "nav-new-conversation");
    assert_eq!(names(&rt), ["Overview", "Conversations"]);
    click(&mut rt, "conv-new-input");
    assert_eq!(kinds(&rt), [Normal, Temporary]);
    rt.paste("Two words");
    settle(&mut rt);
    assert_eq!(kinds(&rt), [Normal, Normal]);

    press(&mut rt, shortcut('w'));
    click(&mut rt, "nav-new-conversation");
    assert!(on_screen(&rt, "Two words"));
    assert_eq!(kinds(&rt), [Normal, Temporary]);
}

/// Catches a form whose first change is lost to the next click.
#[test]
fn a_change_in_a_form_keeps_the_temporary_tab() {
    let (mut rt, _rx) = open("agent-detail", 860.0, |state| {
        state.route = Route::Overview;
    });
    click(&mut rt, "nav-agent-coding-agent");
    assert_eq!(kinds(&rt), [Normal, Temporary]);
    rt.update(|state, _| state.entity_editor.changed());
    settle(&mut rt);
    assert_eq!(kinds(&rt), [Normal, Normal]);
    click(&mut rt, "nav-board-core");
    assert_eq!(names(&rt), ["Overview", "AgentDetail", "Board"]);
}

/// Catches a name or a path that is lost with the page while the member still types it.
#[test]
fn typing_in_app_settings_keeps_the_temporary_tab() {
    for field in ["computer-name-input", "computer-path-codex"] {
        let (mut rt, _rx) = open("computer-signed-in", 1100.0, |state| {
            state.workspace.tabs[0].kind = Temporary;
        });
        click(&mut rt, field);
        assert_eq!(kinds(&rt), [Temporary], "{field}");
        rt.paste("studio");
        settle(&mut rt);
        assert_eq!(kinds(&rt), [Normal], "{field}");
        click(&mut rt, "nav-board-core");
        assert_eq!(names(&rt), ["AppSettings", "Board"], "{field}");
    }
}

/// Catches a setting that changes on a page which the next click then replaces, and a check of the
/// agents that counts as one.
#[test]
fn a_change_of_an_app_setting_keeps_the_temporary_tab() {
    let app_settings = || {
        let (rt, _rx) = open("computer-signed-in", 1300.0, |state| {
            state.assume_app_badge();
            state.assume_login_item(LoginItemStatus::Disabled);
            state.workspace.tabs[0].kind = Temporary;
        });
        rt
    };
    let theme = select_option_key("app-theme", "catppuccin-latte");
    let changes: [&[&str]; 6] = [
        &["app-settings-login-item"],
        &["app-settings-menu-bar"],
        &["app-settings-app-badge"],
        &[&theme],
        &["computer-switch"],
        &["computer-default-agent", "codex"],
    ];
    for presses in changes {
        let mut rt = app_settings();
        if presses == [theme.as_str()] {
            rt.state.theme_select.open();
            settle(&mut rt);
        }
        for key in presses {
            assert_eq!(kinds(&rt), [Temporary], "{key}");
            click(&mut rt, key);
        }
        assert_eq!(kinds(&rt), [Normal], "{presses:?}");
        click(&mut rt, "nav-board-core");
        assert_eq!(names(&rt), ["AppSettings", "Board"], "{presses:?}");
    }

    let mut rt = app_settings();
    click(&mut rt, "settings-computer.check");
    assert_eq!(kinds(&rt), [Temporary]);
}

/// Catches a tab that stays because of a rename in another app or an edit of `config.json`, also
/// while a field has the focus.
#[test]
fn a_change_from_elsewhere_leaves_app_settings_in_the_temporary_tab() {
    for field in [
        None,
        Some("computer-name-input"),
        Some("computer-path-codex"),
    ] {
        let (mut rt, _rx) = open("computer-signed-in", 1100.0, |state| {
            state.workspace.tabs[0].kind = Temporary;
        });
        if let Some(field) = field {
            click(&mut rt, field);
        }
        let mut listed = rt.state.computers.listed.clone();
        let this = rt.state.computers.this.id.clone();
        let own = listed.iter_mut().find(|computer| computer.id == this);
        own.expect("this computer").name = "New Mac".to_owned();
        let mut this = rt.state.computers.this.clone();
        let codex = this.harnesses.entry("codex".to_owned()).or_default();
        codex.path = Some("/opt/codex".into());
        for event in [
            BackendEvent::ComputersLoaded(Ok(listed.clone())),
            BackendEvent::ThisComputerChanged(this),
        ] {
            rt.update(|state, tx| state.apply_backend_event(event, tx));
            settle(&mut rt);
        }
        let computers = &rt.state.computers;
        assert_eq!(computers.name_input.text, "New Mac", "{field:?}");
        assert_eq!(computers.path_inputs["codex"].text, "/opt/codex");
        assert_eq!(kinds(&rt), [Temporary], "{field:?}");

        // The name in the list goes with the list: on another connection, and on an instance that
        // no longer knows computers.
        rt.state.leave_computers();
        settle(&mut rt);
        for list in [Ok(listed), Err(ReadError::NotFound)] {
            let loaded = BackendEvent::ComputersLoaded(list);
            rt.update(|state, tx| state.apply_backend_event(loaded, tx));
            settle(&mut rt);
        }
        assert_eq!(kinds(&rt), [Temporary], "{field:?}");
    }
}

/// Catches a command from the palette whose page the next click replaces, and one from elsewhere
/// that doesn't use the temporary tab.
#[test]
fn the_palette_shows_this_computer_in_a_normal_tab() {
    let window = || {
        let (rt, _rx) = open("computer-signed-in", 1100.0, |state| {
            on_remote(state, true, vec![signed_out(claude()), codex()]);
            state.open_destination(Route::Overview.into(), OpenIn::Normal);
        });
        rt
    };
    let commands = [
        ("Stop running conversations", "computer.toggle"),
        (
            "Sign in to Claude Code from",
            "computer.terminal-sign-in:claude",
        ),
    ];
    for (title, call) in commands {
        for open in [false, true] {
            let mut rt = window();
            let closed = rt.state.workspace.tab_at(0).expect("App settings");
            rt.state.request_close(vec![closed], None);
            settle(&mut rt);
            if open {
                run(&mut rt, "settings.open");
                assert_eq!(kinds(&rt), [Normal, Temporary]);
            }
            press(&mut rt, shortcut('k'));
            rt.paste(title);
            settle(&mut rt);
            press(&mut rt, KeyEvent::from(Key::Enter));
            assert_eq!(names(&rt), ["Overview", "AppSettings"], "{call}");
            assert_eq!(kinds(&rt), [Normal, Normal], "{call}, open: {open}");

            click(&mut rt, "nav-board-core");
            assert_eq!(kinds(&rt), [Normal, Normal, Temporary], "{call}");
        }
        let mut rt = window();
        let closed = rt.state.workspace.tab_at(0).expect("App settings");
        rt.state.request_close(vec![closed], None);
        run(&mut rt, call);
        assert_eq!(kinds(&rt), [Normal, Temporary], "{call}");
    }
}

/// Catches a choice of the computer for a conversation that is lost to the next click.
#[test]
fn a_choice_of_where_a_conversation_runs_keeps_the_temporary_tab() {
    let (mut rt, _rx) = open("conversations-runs-on", 860.0, |state| {
        state.workspace.tabs[0].kind = Temporary;
    });
    assert_eq!(kinds(&rt), [Temporary]);
    click(&mut rt, "computer_studio");
    assert_eq!(kinds(&rt), [Normal]);
}

/// Catches a filter that keeps the temporary tab.
#[test]
fn a_filter_leaves_the_temporary_tab_temporary() {
    let (mut rt, _rx) = open("tasks", 860.0, |state| state.route = Route::Overview);
    click(&mut rt, "nav-tasks-core");
    click(&mut rt, "tasks-filter-input");
    rt.paste("core");
    settle(&mut rt);
    assert!(!rt.state.tasks_filter["core"].text.is_empty());
    assert_eq!(kinds(&rt), [Normal, Temporary]);
}

/// Catches a run on a page that opens in the drawer, and a menu without a way to the drawer.
#[test]
fn a_run_on_a_page_opens_in_the_temporary_tab() {
    let (mut rt, _rx) = open("task", 860.0, |_| {});
    secondary_click(&mut rt, "task-step-header-run-142");
    click(&mut rt, "open-in-drawer");
    assert!(rt.state.run_drawer.is_some());
    assert_eq!(names(&rt), ["#142"]);

    click(&mut rt, "run-drawer-close");
    click(&mut rt, "task-step-loop-run-142");
    assert!(rt.state.run_drawer.is_none());
    assert_eq!(names(&rt), ["#142", "run-142"]);
    assert_eq!(kinds(&rt), [Normal, Temporary]);
}

/// Catches a restart that loses which tab is temporary or pinned.
#[test]
fn the_kinds_of_the_tabs_come_back_after_a_restart() {
    let (mut rt, mut rx) = open("tabs", 860.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    run(&mut rt, "tab.pin:2");
    click(&mut rt, "nav-tasks-core");
    let before = names(&rt);
    assert_eq!(
        before,
        ["Board", "Overview", "#142", "Tasks", "run-142", "Loops"]
    );
    let memory = saves(&mut rx).pop().expect("a save");

    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    start(&mut rt, "one", memory);
    settle(&mut rt);
    assert_eq!(names(&rt), before);
    assert_eq!(
        kinds(&rt),
        [Pinned, Normal, Normal, Temporary, Normal, Normal]
    );
    assert_eq!(rt.state.route, tasks());
}

/// Catches a pinned tab that the key, a middle click, or another tab's menu closes.
#[test]
fn a_pinned_tab_stays_open() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    run(&mut rt, "tab.pin:2");
    let board_tab = tab_key(rt.state.workspace.tab_at(0).expect("the pinned tab"));
    press(&mut rt, shortcut('1'));
    middle_click(&mut rt, &board_tab);
    press(&mut rt, shortcut('w'));
    assert_eq!(rt.state.workspace.len(), 5);
    assert!(
        matches!(rt.state.route, Route::TaskDetail { number: 142, .. }),
        "the tab used before the pinned one"
    );

    // The tab whose menu it is stays, and is on screen then.
    let overview = tab_key(rt.state.workspace.tab_at(1).expect("a tab"));
    secondary_click(&mut rt, &overview);
    click(&mut rt, "close-others");
    assert_eq!(pages(&rt.state), [board(), Route::Overview]);
    assert_eq!(rt.state.route, Route::Overview);

    secondary_click(&mut rt, &board_tab);
    press(&mut rt, KeyEvent::from(Key::Text("w".to_owned())));
    assert_eq!(pages(&rt.state), [Route::Overview]);
}

/// Catches a tab that is dropped among the pinned ones and isn't pinned, and a pinned tab that
/// stays pinned outside them.
#[test]
fn a_drag_pins_a_tab_among_the_pinned_ones() {
    let (mut rt, _rx) = open("tabs-pinned", 860.0, |_| {});
    let before = names(&rt);
    assert_eq!(kinds(&rt), [Pinned, Pinned, Normal, Normal, Normal]);
    drag(&mut rt, 3, 1);
    assert_eq!(kinds(&rt), [Pinned, Pinned, Pinned, Normal, Normal]);
    assert_eq!(names(&rt)[1], before[3]);
    drag(&mut rt, 0, 4);
    assert_eq!(kinds(&rt), [Pinned, Pinned, Normal, Normal, Normal]);
    assert_eq!(names(&rt)[4], before[0]);
}

/// Catches a pin that doesn't unpin its own tab, and one that hides the title.
#[test]
fn the_pin_of_a_tab_unpins_it() {
    let (mut rt, _rx) = open("tabs-pinned", 860.0, |_| {});
    let tab = rt.state.workspace.tab_at(1).expect("a pinned tab");
    assert!(on_screen(&rt, &rt.state.tab_title(tab)));
    let ([x, y, width, height], _) = rt.presented(&tab_key(tab)).expect("the tab");
    let point = (x + width - 14.0, y + height / 2.0);
    rt.pointer_move(point.0, point.1);
    rt.frame(FRAME);
    rt.pointer_down(point.0, point.1);
    rt.pointer_up(point.0, point.1);
    settle(&mut rt);
    assert_eq!(kinds(&rt), [Pinned, Normal, Normal, Normal, Normal]);
    assert_eq!(rt.state.workspace.tab_at(1), Some(tab));
}

/// Catches close buttons of which every second press does nothing.
#[test]
fn the_close_button_closes_one_tab_after_the_other() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    press(&mut rt, shortcut('1'));
    let first = tab_key(rt.state.workspace.tab_at(0).expect("a tab"));
    let ([x, y, width, height], _) = rt.presented(&first).expect("the tab");
    let (x, y) = (x + width - 14.0, y + height / 2.0);
    for left in [4, 3] {
        rt.pointer_move(x, y);
        rt.frame(FRAME);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        // The closed tab leaves the strip, in less than the time of a double click.
        rt.frame(0.35);
        settle(&mut rt);
        assert_eq!(rt.state.workspace.len(), left);
    }
}

/// Catches a quick press that shows the list, a hold that doesn't, a release that selects nothing,
/// and an Escape that selects a tab.
#[test]
fn control_tab_selects_the_tabs_in_the_order_of_their_last_use() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let before = pages(&rt.state);
    for place in ['4', '1'] {
        press(&mut rt, shortcut(place));
    }
    let shown = |rt: &Runtime<AppState>| rt.find("tab-switcher").is_some();

    control(&mut rt, true);
    control_tab(&mut rt, false);
    assert!(!shown(&rt));
    assert_eq!(rt.state.route, before[0], "until Control comes up");
    control(&mut rt, false);
    assert_eq!(rt.state.route, before[3]);
    settle(&mut rt);

    // From the run: Overview, then the task.
    control(&mut rt, true);
    control_tab(&mut rt, false);
    rt.frame(0.2);
    settle(&mut rt);
    assert!(shown(&rt));
    control_tab(&mut rt, false);
    control_tab(&mut rt, false);
    control_tab(&mut rt, true);
    control(&mut rt, false);
    settle(&mut rt);
    assert_eq!(rt.state.route, before[2]);
    assert!(!shown(&rt));

    // The palette selects at once, because no key is held.
    run(&mut rt, "tab.recent");
    assert_eq!(rt.state.route, before[3]);
    run(&mut rt, "tab.recent");
    assert_eq!(rt.state.route, before[2]);

    control(&mut rt, true);
    control_tab(&mut rt, false);
    rt.key(KeyEvent {
        key: Key::Escape,
        mods: Mods {
            ctrl: true,
            ..Mods::default()
        },
    });
    control(&mut rt, false);
    assert_eq!(rt.state.route, before[2]);
}

/// Catches a chosen tab out of sight at the end of a long list.
#[test]
fn the_chosen_recent_tab_is_in_sight() {
    let (mut rt, _rx) = open("tabs-many", 860.0, |state| {
        for number in 201..=206 {
            state.open_behind(
                Route::TaskDetail {
                    project: "core".to_owned(),
                    repository: "acme/core".to_owned(),
                    number,
                }
                .into(),
            );
        }
    });
    control(&mut rt, true);
    control_tab(&mut rt, true);
    rt.frame(0.2);
    settle(&mut rt);
    let switcher = rt.state.workspace.switcher.as_ref().expect("the list");
    let chosen = switcher.chosen().expect("a tab");
    assert_eq!(switcher.tabs().last(), Some(&chosen));
    let ([_, y, _, height], _) = rt.presented(&row_key(chosen)).expect("its row");
    let ([_, top, _, room], _) = rt.presented(LIST).expect("the list");
    assert!(y >= top && y + height <= top + room + 1.0);
}

/// Catches tabs narrower than 120 points, and a full strip without the list of all tabs.
#[test]
fn a_full_strip_has_a_list_of_every_tab() {
    let (rt, _rx) = open("tabs", 860.0, |_| {});
    assert!(rt.find("tab-list-button").is_none());

    let (mut rt, _rx) = open("tabs-many", 860.0, |_| {});
    let selected = tab_key(rt.state.workspace.selected());
    let ([x, _, width, _], _) = rt.presented(&selected).expect("the selected tab");
    assert!((width - 120.0).abs() < 1.0, "{width}");
    let ([left, _, room, _], _) = rt.presented(&format!("{STRIP}-scroll")).expect("the strip");
    let ([list, ..], _) = rt.presented("tab-list-button").expect("the button");
    let ([add, ..], _) = rt.presented("tab-new").expect("the button after it");
    assert!(x + width <= left + room + 1.0 && left + room <= list && list < add);

    click(&mut rt, "tab-list-button");
    let first = rt.state.workspace.tab_at(1).expect("the board");
    click(&mut rt, &format!("tab-list-{first}"));
    assert_eq!(rt.state.route, board());
    assert!(rt.find(&format!("tab-list-{first}")).is_none());
}

/// Catches a path that repeats what the tab says, and a page without pages above it that has one.
#[test]
fn the_path_has_only_the_pages_above_the_one_on_screen() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let path = |rt: &Runtime<AppState>| -> Vec<String> {
        let crumbs = breadcrumbs(rt).into_iter();
        crumbs.map(|(name, _)| name).collect()
    };
    let last = |rt: &Runtime<AppState>| path(rt).last().cloned();
    assert_eq!(last(&rt).as_deref(), Some("All tasks"));
    for place in ['1', '2', '5'] {
        press(&mut rt, shortcut(place));
        assert!(
            path(&rt).is_empty(),
            "{:?}: {:?}",
            rt.state.route,
            path(&rt)
        );
    }
}

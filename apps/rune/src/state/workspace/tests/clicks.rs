//! The controls that prepare for the page they open, on a click for a normal tab.

use super::*;

/// Catches a middle click that the palette ignores, or that leaves the palette open.
#[test]
fn a_middle_click_in_the_palette_opens_a_page() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    press(&mut rt, shortcut('k'));
    rt.paste("core · board");
    settle(&mut rt);
    let rows = rt.elements().into_iter().filter(|e| !e.exiting);
    let row = rows
        .filter(|e| e.path.contains("/palette-row-0/"))
        .find_map(|e| e.key.filter(|_| e.role == "button"))
        .expect("a row");
    middle_click(&mut rt, &row);

    assert_eq!(pages(&rt.state), [Route::Overview, board()]);
    assert_eq!(rt.state.route, board());
    assert!(!rt.state.palette_open);
}

/// Catches a middle click that the menu of a conversation ignores, and one on another entry that
/// opens the conversation.
#[test]
fn a_middle_click_in_the_menu_of_a_conversation_opens_it() {
    for entry in ["open", "open-in-new-tab"] {
        let (mut rt, _rx) = open("sidebar-conversation-menu", 860.0, |_| {});
        middle_click(&mut rt, "archive");
        assert_eq!(pages(&rt.state), [Route::Overview]);
        assert!(rt.state.row_menu.is_some());

        middle_click(&mut rt, entry);
        assert_eq!(pages(&rt.state), [Route::Overview, Route::Conversations]);
        assert_eq!(rt.state.route, Route::Conversations);
        assert!(rt.state.row_menu.is_none());
    }
}

/// Catches an entry of a menu or of its submenu that ignores a middle click, one that opens another
/// page, and a menu that stays open after the click.
#[test]
fn a_middle_click_in_a_menu_opens_the_page_of_the_entry() {
    let run = |id: &str| Route::RunDetail {
        project: Some("core".into()),
        run_id: id.into(),
    };
    let history = Route::ProjectHistory {
        project: "core".into(),
    };
    let cases = [
        ("board-menu-runs", "open-run", run("run-142")),
        (
            "board-menu-runs",
            "history-run-run-oldest",
            run("run-oldest"),
        ),
        ("task-menu-run", "open", run("run-142")),
        ("loops-menu", "drawer-actions-menu-item-history", history),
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
    for (scene, entry, page) in cases {
        let (mut rt, _rx) = open(scene, 860.0, |_| {});
        let on_screen = rt.state.route.clone();
        middle_click(&mut rt, entry);

        assert_eq!(pages(&rt.state), [on_screen, page.clone()], "{entry}");
        assert_eq!(rt.state.route, page, "{entry}");
        assert!(rt.find(entry).is_none(), "{entry} closes its menu");
    }
}

/// Catches a **Cancel** that empties the form, though the form stays on screen.
#[test]
fn cancel_opens_overview_beside_the_new_project_and_keeps_its_name() {
    for (click_for_tab, shown) in [
        (
            middle_click as fn(&mut Runtime<AppState>, &str),
            Route::Overview,
        ),
        (primary_click, Route::NewProject),
    ] {
        let (mut rt, _rx) = open("project-settings", 860.0, |_| {});
        run(&mut rt, "project.new");
        click(&mut rt, "create-entity-name-project");
        rt.paste("Widget");
        settle(&mut rt);
        click_for_tab(&mut rt, "create-entity-cancel-project");

        assert_eq!(pages(&rt.state), [Route::NewProject, Route::Overview]);
        assert_eq!(rt.state.route, shown);
        assert_eq!(rt.state.entity_editor.create_name_input.text, "Widget");
    }
}

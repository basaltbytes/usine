mod conversations;
mod keyboard;
mod runs;

use rune::{Key, KeyEvent, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::commands::{AppCommand, BackendEvent};

use crate::state::{AppState, Route};
use crate::ui::tests_layout::{accessibility_node as node, mount_scene};

const SIZE: (f32, f32) = (1360.0, 1400.0);

fn mount(scene: &str) -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, mut rx) = mount_scene(scene, SIZE, |_| {});
    rt.on_key = Some(crate::ui::on_key);
    while rx.try_recv().is_ok() {}
    (rt, rx)
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn y(rt: &Runtime<AppState>, key: &str) -> f32 {
    rt.find(key).unwrap_or_else(|| panic!("missing {key}")).1
}

fn command(rt: &mut Runtime<AppState>, key: char) {
    rt.key(KeyEvent::from(Key::Command(key)));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// Keys of the highlighted sidebar rows.
fn highlighted(rt: &Runtime<AppState>) -> Vec<String> {
    rt.elements()
        .into_iter()
        .filter(|e| e.item_selected)
        .filter_map(|e| e.key)
        .filter(|key| key.starts_with("nav-"))
        .collect()
}

#[test]
fn a_project_conversation_is_listed_under_its_project_only() {
    let (rt, _rx) = mount("sidebar");
    let projects = y(&rt, "section-projects/section-header");
    assert!(y(&rt, "nav-conversation-conv-2") < projects);
    assert!(y(&rt, "nav-conversation-conv-4") < projects);
    let billing = y(&rt, "nav-project-billing");
    let core = y(&rt, "nav-conversation-conv-1");
    assert!(y(&rt, "nav-project-core") < core && core < billing);
    assert!(billing < y(&rt, "nav-conversation-conv-3"));
    for id in ["conv-1", "conv-2", "conv-3", "conv-4"] {
        let key = format!("nav-conversation-{id}");
        let rows = rt.elements();
        let rows = rows.iter().filter(|e| e.key.as_deref() == Some(&key));
        assert_eq!(rows.count(), 1, "{id}");
    }
}

#[test]
fn the_highlight_follows_the_page_while_a_conversation_loads() {
    let (mut rt, _rx) = mount("conversations");
    assert_eq!(highlighted(&rt), ["nav-conversation-conv-1"]);

    // The page must not keep showing the previous conversation under the new highlight.
    click(&mut rt, "nav-conversation-conv-2");
    assert_eq!(highlighted(&rt), ["nav-conversation-conv-2"]);
    assert!(rt.find("page-conv-loading-conv-2").is_some());
    assert!(rt.find("page-conv-thread-conv-1").is_none());
    assert!(rt.elements().iter().any(|e| {
        e.path.contains("breadcrumbs") && e.text.as_deref() == Some("Worker capacity summary")
    }));

    click(&mut rt, "nav-new-conversation");
    assert_eq!(highlighted(&rt), ["nav-new-conversation"]);
    assert!(rt.find("conv-new-input").is_some());

    click(&mut rt, "nav-tasks-core");
    assert_eq!(highlighted(&rt), ["nav-tasks-core"]);
    // The project row stands for its pages while it is folded.
    click(&mut rt, "nav-project-core");
    assert!(rt.find("nav-tasks-core").is_none());
    assert_eq!(highlighted(&rt), ["nav-project-core"]);
}

#[test]
fn folds_are_saved_and_come_back_with_the_preferences() {
    let (mut rt, mut rx) = mount("sidebar");
    click(&mut rt, "section-conversations/section-header");
    assert!(rt.find("nav-conversation-conv-2").is_none());
    assert!(rt.find("nav-conversation-conv-1").is_some());
    click(&mut rt, "nav-fold-agents");
    assert!(rt.find("nav-agent-coding-agent").is_none());
    assert_eq!(rt.state.route, Route::Overview, "the chevron opens no page");
    let mut folded = std::collections::BTreeSet::new();
    while let Ok(command) = rx.try_recv() {
        if let AppCommand::SetSidebarFolded { key, folded: true } = command {
            folded.insert(key);
        }
    }

    let (mut restarted, _rx) = mount("sidebar");
    restarted.update(|state, tx| {
        state.apply_backend_event(
            BackendEvent::PreferencesLoaded {
                folded_lanes: Default::default(),
                folded_sidebar: folded,
                reader: Default::default(),
            },
            tx,
        );
    });
    restarted.frame(1.0 / 60.0);
    assert!(restarted.find("nav-conversation-conv-2").is_none());
    assert!(restarted.find("nav-agent-coding-agent").is_none());
    assert!(restarted.find("nav-worker-local-worker").is_some());
}

#[test]
fn running_groups_work_by_project_even_when_the_project_has_several_repositories() {
    let (mut rt, _rx) = mount("sidebar");
    // Both runs are in the second repository of the Billing project.
    let conversations = y(&rt, "section-conversations/section-header");
    let core = y(&rt, "nav-task-acme_core-139");
    for key in ["nav-run-run-27", "nav-run-run-31"] {
        let row = y(&rt, key);
        assert!(core < row && row < conversations, "{key}");
    }
    assert!(
        rt.elements().iter().any(|e| {
            e.path.contains("nav-run-run-27") && e.text.as_deref() == Some("Approval")
        })
    );

    click(&mut rt, "nav-run-run-31");
    let drawer = rt.state.run_drawer.as_ref().map(|d| d.run_id.clone());
    assert_eq!(drawer.as_deref(), Some("run-31"));
    rt.key(KeyEvent::from(Key::Escape));
    rt.settle_all();

    // A used-up budget has no run to open.
    click(&mut rt, "nav-task-acme_core-139");
    assert_eq!(
        rt.state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 139,
        }
    );
}

#[test]
fn agents_and_workers_open_their_pages_and_keep_their_lists_reachable() {
    let (mut rt, _rx) = mount("sidebar");
    click(&mut rt, "nav-agent-coding-agent");
    assert_eq!(
        rt.state.route,
        Route::AgentDetail {
            agent: "coding-agent".to_owned()
        }
    );
    assert_eq!(highlighted(&rt), ["nav-agent-coding-agent"]);
    click(&mut rt, "nav-worker-local-worker");
    assert_eq!(
        rt.state.route,
        Route::WorkerDetail {
            worker: "local-worker".to_owned()
        }
    );
    click(&mut rt, "nav-workers");
    assert_eq!(rt.state.route, Route::Workers);
    assert_eq!(highlighted(&rt), ["nav-workers"]);
}

#[test]
fn agents_load_for_the_sidebar_without_opening_a_configuration_page() {
    let (mut rt, mut rx) = mount("sidebar");
    let mut reads = |rt: &mut Runtime<AppState>| {
        rt.update(|state, tx| {
            state.apply_backend_event(BackendEvent::AgentsLoaded(Vec::new()), tx);
        });
        std::iter::from_fn(|| rx.try_recv().ok())
            .any(|command| matches!(command, AppCommand::LoadConfiguration))
    };
    assert!(reads(&mut rt));
    rt.state.session_permissions.clear();
    assert!(!reads(&mut rt), "a member who sees no agents reads none");
}

#[test]
fn the_account_menu_closes_on_a_press_elsewhere_and_opens_tokens() {
    let (mut rt, _rx) = mount("sidebar");
    click(&mut rt, "sidebar-account");
    rt.pointer_down(900.0, 500.0);
    rt.pointer_up(900.0, 500.0);
    refresh(&mut rt);
    assert!(rt.find("sidebar-account-menu-item-tokens").is_none());

    // Without its row, or under the palette, the menu would float over the page.
    for key in ['b', 'k'] {
        let mut toggle = KeyEvent::from(Key::Command(key));
        toggle.mods.shift = key == 'b';
        click(&mut rt, "sidebar-account");
        assert!(rt.find("sidebar-account-menu-item-tokens").is_some());
        for open in [false, true] {
            rt.key(toggle.clone());
            refresh(&mut rt);
            let menu = rt.find("sidebar-account-menu-item-tokens");
            assert!(menu.is_none(), "{key}, toggled back: {open}");
        }
    }

    click(&mut rt, "sidebar-account");
    click(&mut rt, "sidebar-account-menu-item-tokens");
    assert_eq!(rt.state.route, Route::Tokens);
    assert!(rt.find("sidebar-account-menu-item-tokens").is_none());
}

#[test]
fn a_shortcut_that_opens_a_page_closes_the_account_menu() {
    for (key, route) in [('n', Route::Conversations), ('1', Route::Overview)] {
        let (mut rt, _rx) = mount("sidebar");
        rt.state.navigate(Route::Plugins);
        refresh(&mut rt);
        click(&mut rt, "sidebar-account");
        assert!(rt.find("sidebar-account-menu-item-tokens").is_some());
        command(&mut rt, key);
        assert_eq!(rt.state.route, route);
        assert!(rt.find("sidebar-account-menu-item-tokens").is_none());
    }
}

/// Catches a hint that shows its keys on screen but tells a screen reader nothing, or that reads
/// each cap out as a separate item.
#[test]
fn a_screen_reader_hears_a_row_and_its_shortcut_as_one_item() {
    let (rt, _rx) = mount("sidebar");
    let row = node(&rt, "nav-new-conversation");
    assert_eq!(row["name"], "New conversation");
    assert_eq!(
        row["shortcut"],
        crate::ui::conversations::NEW_SHORTCUT.label()
    );
    assert!(row["children"].as_array().is_none_or(Vec::is_empty));
}

#[test]
fn command_n_starts_a_conversation_in_the_project_on_screen() {
    let (mut rt, _rx) = mount("sidebar");
    let mut board = |project: &str| {
        rt.state.navigate(Route::Board {
            project: project.to_owned(),
        });
        rt.key(KeyEvent::from(Key::Command('n')));
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, Route::Conversations);
        assert_eq!(
            rt.state.default_new_conversation_scope().as_deref(),
            Some(project)
        );
    };
    board("billing");
    board("core");
}

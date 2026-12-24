use std::collections::HashSet;

use rune::{Key, KeyEvent, Mods, PhysicalKeyCode, Runtime, TextEdit};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{FactoryOverview, NeedView};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::config::OperatorConfig;

use super::{Command, CommandCall, CommandId};
use crate::registry::Owner;
use crate::state::{AppState, Route, scenes};
use crate::ui::tests::{build_scene_runtime, shortcut};

mod presses;
mod scripts;
mod shared_keys;

type Sent = mpsc::UnboundedReceiver<AppCommand>;

/// Opens `scene` with a `keymap` read from `config.json`.
fn open(scene: &str, keymap: Value) -> (Runtime<AppState>, Sent) {
    let (mut rt, mut sent) = build_scene_runtime(scene);
    load(
        &mut rt,
        Ok(OperatorConfig {
            keymap,
            ..Default::default()
        }),
    );
    while sent.try_recv().is_ok() {}
    (rt, sent)
}

fn load(rt: &mut Runtime<AppState>, config: Result<OperatorConfig, String>) {
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::OperatorConfigLoaded(config), tx);
    });
    frame(rt);
}

fn frame(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn press(rt: &mut Runtime<AppState>, ev: KeyEvent) {
    rt.key(ev);
    frame(rt);
}

fn sent_commands(sent: &mut Sent) -> Vec<AppCommand> {
    std::iter::from_fn(|| sent.try_recv().ok()).collect()
}

fn letter(key: &str) -> KeyEvent {
    KeyEvent::from(Key::Text(key.to_owned()))
}

fn refreshed(sent: &mut Sent) -> bool {
    let mut sent = sent_commands(sent).into_iter();
    sent.any(|cmd| matches!(cmd, AppCommand::RefreshAll))
}

fn shortcut_of(rt: &Runtime<AppState>, key: &str) -> Value {
    fn find<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
        if node["key"] == key {
            return Some(node);
        }
        let children = node["children"].as_array()?;
        children.iter().find_map(|child| find(child, key))
    }
    let tree = rt.accessibility_json();
    let node = find(&tree, key).unwrap_or_else(|| panic!("missing {key}"));
    node["shortcut"].clone()
}

/// Catches an override that adds a chord but leaves the default command on it, and one that a
/// different spelling of the same keys slips past.
#[test]
fn a_rebound_chord_runs_its_new_command_and_no_longer_the_old_one() {
    let keymap = json!({ "Shift+Mod+P": "palette.open", "mod+k": "view.refresh" });
    let (mut rt, mut sent) = open("overview", keymap);
    press(&mut rt, shortcut('k'));
    assert!(!rt.state.palette_open);
    assert!(refreshed(&mut sent));

    let mut palette = shortcut('p');
    palette.mods.shift = true;
    press(&mut rt, palette);
    assert!(rt.state.palette_open);
}

/// Catches `null` read as a missing entry, which would leave the default in place.
#[test]
fn an_unbound_default_does_nothing_and_shows_no_hint() {
    let (mut rt, mut sent) = open("sidebar", json!({ "mod+r": null, "mod+n": null }));
    press(&mut rt, shortcut('r'));
    assert!(!refreshed(&mut sent));
    press(&mut rt, shortcut('n'));
    assert_ne!(rt.state.route, Route::Conversations);
    assert_eq!(shortcut_of(&rt, "nav-new-conversation"), Value::Null);
}

/// Catches a typo that drops the whole keymap, takes the default away from its chord, or goes
/// unreported.
#[test]
fn a_bad_entry_is_named_once_and_the_other_entries_still_work() {
    let keymap = json!({
        "mod+hyperspace": "palette.open",
        "mod+k": "palette.opne",
        "mod+u": 3,
        "mod+m": "task.move",
        "mod+r": "run.open:",
        "mod+1": "task.open:foo",
        "mod+j": "view.refresh",
    });
    let (mut rt, mut sent) = open("overview", keymap);
    assert_eq!(rt.state.toast_count(), 1);
    for skipped in [
        "mod+hyperspace",
        "palette.opne",
        "mod+u",
        "task.move",
        "no target after run.open:",
        "task.open can't use the target \"foo\"",
    ] {
        assert!(rt.state.has_error_toast(skipped), "{skipped}");
    }
    assert!(!rt.state.has_error_toast("mod+j"));
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
    press(&mut rt, shortcut('r'));
    assert!(refreshed(&mut sent), "the default of a skipped entry");
    press(&mut rt, shortcut('k'));
    assert!(rt.state.palette_open);
}

/// Catches a toast that shows a secret written in the wrong place of the file.
#[test]
fn a_text_that_is_not_an_id_is_never_quoted() {
    let mut keymap = json!({
        "mod+j": "https://me:s3cret@h.example",
        "mod+u": { "token": "s3cret" },
        "mod+i": "task.open:me:s3cret@h.example",
        "mod+o": "my s3cret:",
        "mod+y": "s3cret".repeat(4),
        "https://me:s3cret@h.example": null,
    });
    keymap["s3cret".repeat(4)] = json!("palette.open");
    let (rt, _sent) = open("overview", keymap);
    assert!(!rt.state.has_error_toast("s3cret"));
    for named in [
        "\"mod+j\" (a string,",
        "\"mod+u\" (an object,",
        "\"mod+i\" (task.open can't use its target",
        "\"mod+o\" (a string,",
        "\"mod+y\" (a string,",
        "keymap[5], a string (unknown key)",
        "keymap[6], a string (unknown key)",
    ] {
        assert!(rt.state.has_error_toast(named), "{named}");
    }
}

/// Catches a file saved halfway through an edit, which would take every binding away.
#[test]
fn an_unreadable_file_leaves_the_keys_as_they_are() {
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "view.refresh" }));
    load(&mut rt, Err("expected `,` at line 4".to_owned()));
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
}

/// Catches a single-letter binding that eats the operator's typing, and a key without a modifier
/// that runs its command from a field that has no use for it.
#[test]
fn a_plain_binding_waits_until_no_field_has_focus() {
    let keymap = json!({ "j": "view.refresh", "f5": "view.refresh" });
    let (mut rt, mut sent) = open("members", keymap);
    let f5 = || KeyEvent::from(Key::Function(5));
    rt.click("members-add-login-input");
    press(&mut rt, letter("j"));
    assert_eq!(rt.state.members_ui.add_login.text, "j");
    assert!(!refreshed(&mut sent));
    press(&mut rt, f5());
    assert!(!refreshed(&mut sent), "f5 in the field");

    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    press(&mut rt, letter("j"));
    assert_eq!(rt.state.members_ui.add_login.text, "j");
    assert!(refreshed(&mut sent));
    press(&mut rt, f5());
    assert!(refreshed(&mut sent), "f5 outside the field");
}

/// Catches a hint that still reads a constant after its command moved to another chord.
#[test]
fn hints_show_the_chord_that_runs_the_command_now() {
    let keymap = json!({
        "mod+j": "palette.open",
        "mod+shift+n": "conversation.new",
        "mod+shift+s": "editor.save",
        "mod+shift+u": "sidebar.toggle",
        "f5": "view.refresh",
    });
    let (mut rt, _sent) = open("agent-detail-unsaved", keymap);
    let label = |chord: &str| Value::from(chord.parse::<rune::Chord>().expect("chord").label());
    for (key, chord) in [
        ("toolbar-palette", "mod+j"),
        ("nav-new-conversation", "mod+shift+n"),
        ("entity-save-agent-coding-agent", "mod+shift+s"),
        ("sidebar-toggle", "mod+shift+u"),
        ("toolbar-refresh", "f5"),
    ] {
        assert_eq!(shortcut_of(&rt, key), label(chord), "{key}");
    }
    press(&mut rt, shortcut('j'));
    assert_eq!(
        shortcut_of(&rt, "palette-item-view.refresh"),
        label("f5"),
        "palette"
    );
}

/// Catches a chord bound to a page's command that works only once the palette listed it, or that
/// still works under a dialog that covers the page.
#[test]
fn a_chord_runs_a_page_command_while_its_page_offers_it() {
    let (mut rt, mut sent) = open("task", json!({ "mod+m": "task.move:ready" }));
    let moves = |sent: &mut Sent| {
        let sent = std::iter::from_fn(|| sent.try_recv().ok());
        sent.filter(
            |cmd| matches!(cmd, AppCommand::MoveItemLane { to_lane, .. } if to_lane == "ready"),
        )
        .count()
    };
    let task = rt.state.active_task.as_mut().expect("task");
    task.confirm_merge_pr = Some((188, "head".to_owned()));
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 0);

    press(&mut rt, KeyEvent::from(Key::Escape));
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 1);

    rt.update(|state, _| state.navigate(Route::Overview));
    frame(&mut rt);
    while sent.try_recv().is_ok() {}
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 0);
}

/// Catches a French keyboard losing ⌘1, because its digit row types digits with Shift.
#[test]
fn a_digit_chord_works_where_digits_need_shift() {
    let (mut rt, _sent) = open("board", Value::Null);
    let mut one = shortcut('1');
    one.mods = Mods {
        cmd: true,
        shift: true,
        ..Mods::default()
    };
    rt.key_with(one.clone(), PhysicalKeyCode::Digit1, Some('1'));
    frame(&mut rt);
    assert_ne!(rt.state.route, Route::Overview, "⇧⌘1 on a US keyboard");
    rt.key_with(one, PhysicalKeyCode::Digit1, Some('&'));
    frame(&mut rt);
    assert_eq!(rt.state.route, Route::Overview);
}

/// Catches a registry that is fixed at startup: a script adds its commands later, after the
/// operator already bound a key to one.
#[test]
fn a_command_registered_later_gets_its_keys_and_palette_row_and_loses_them_again() {
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "acme.sync" }));
    let sync = CommandId::new("acme.sync");
    let command = Command::new(sync.clone(), "Sync Acme", |state, _| {
        state.send(AppCommand::RefreshAll);
    });
    rt.state.commands.register(command);
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
    press(&mut rt, shortcut('k'));
    assert!(rt.find("palette-item-acme.sync").is_some());
    press(&mut rt, KeyEvent::from(Key::Escape));

    rt.state.commands.unregister(&Owner::App, &sync);
    press(&mut rt, shortcut('j'));
    assert!(!refreshed(&mut sent));
    press(&mut rt, shortcut('k'));
    assert!(rt.find("palette-item-acme.sync").is_none());
}

/// Catches a chord that picks one of two controls it can't tell apart, and a palette row that runs
/// the control of its neighbour.
#[test]
fn a_chord_for_two_identical_commands_runs_neither_and_each_palette_row_runs_its_own() {
    let (mut rt, mut sent) = open("overview", Value::Null);
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!("overview")
    };
    // Only the first asks before it runs.
    let action = |label: &str, confirm: bool| json!({ "_tag": "Operation", "label": label, "operation": "source.repair", "confirm": confirm });
    needs_you.push(NeedView::from_raw(json!({
        "_tag": "SourceFailureNeed", "id": "sync",
        "notice": { "title": "Sync", "actions": [action("Ask", true), action("Repair", false)] }
    })));
    rt.invalidate();
    frame(&mut rt);
    let repair = |rt: &Runtime<AppState>| {
        let entries = rt.state.commands.entries(&rt.state);
        let entry = entries.into_iter().find(|e| e.title == "Repair · Sync");
        entry.and_then(|e| e.call).expect("page command")
    };
    let call = repair(&rt).to_string();
    let keymap = json!({ "mod+j": call });
    load(
        &mut rt,
        Ok(OperatorConfig {
            keymap,
            ..OperatorConfig::default()
        }),
    );
    let repaired = |sent: &mut Sent| {
        std::iter::from_fn(|| sent.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::CallOperation { .. }))
    };
    press(&mut rt, shortcut('j'));
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(!repaired(&mut sent));

    press(&mut rt, shortcut('k'));
    rt.state.palette_query = TextEdit::new("Repair · Sync");
    rt.state.palette_query.focused = true;
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, KeyEvent::from(Key::Enter));
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(repaired(&mut sent));
}

/// Catches two actions of a page under one ID and target: a key could run neither.
#[test]
fn every_page_action_has_its_own_id_and_target() {
    for (scene, _) in scenes() {
        let (rt, _sent) = build_scene_runtime(scene);
        let entries = rt.state.commands.entries(&rt.state);
        let mut calls = HashSet::new();
        for call in entries.into_iter().filter_map(|entry| entry.call) {
            assert!(calls.insert(call.clone()), "{scene}: {call} twice");
        }
    }
}

/// Catches a task that opens under the wrong repository when Overview knows no project for it.
#[test]
fn a_task_without_a_known_project_opens_in_its_repository() {
    let (mut rt, _sent) = open("overview", Value::Null);
    for (project, repository) in [("core", "acme/app"), ("acme/app", "acme/app")] {
        let task = super::task_target(project, repository, 7);
        rt.update(|state, tx| {
            assert!(state.run_command(task, tx));
        });
        let expected = Route::TaskDetail {
            project: project.to_owned(),
            repository: repository.to_owned(),
            number: 7,
        };
        assert_eq!(rt.state.route, expected);
    }
}

/// Catches a page action whose ID no key can name, because the registry doesn't declare it.
#[test]
fn every_command_that_the_palette_lists_can_be_bound() {
    for (scene, _) in scenes() {
        let (mut rt, _sent) = build_scene_runtime(scene);
        rt.state.palette_query = TextEdit::default();
        let entries = rt.state.commands.entries(&rt.state);
        let calls: Vec<CommandCall> = entries.into_iter().filter_map(|entry| entry.call).collect();
        for call in calls {
            let commands = &mut rt.state.commands;
            let mut skipped = commands.set_keymap(&json!({ "f9": call.to_string() }));
            skipped.extend(commands.unresolved());
            assert!(skipped.is_empty(), "{scene}: {skipped:?}");
        }
    }
}

/// Catches a control that acts by itself, so that its key and a command that takes its place do
/// something else.
#[test]
fn every_control_runs_the_command_that_a_key_would_run() {
    let controls = [
        ("sidebar", "sidebar-toggle", "sidebar.toggle"),
        ("sidebar", "toolbar-palette", "palette.open"),
        ("sidebar", "toolbar-conversations", "supervisor.toggle"),
        ("sidebar", "toolbar-notifications", "tray.toggle"),
        ("sidebar", "toolbar-open-browser", "browser.open"),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-tokens",
            "nav.tokens",
        ),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-connections",
            "connections.open",
        ),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-updates",
            "updates.open",
        ),
        (
            "sidebar-account-menu",
            "sidebar-account-menu-item-sign-out",
            "account.sign-out",
        ),
        ("no-project-access", "nav-tokens", "nav.tokens"),
        ("no-project-access", "no-access-tokens", "nav.tokens"),
        (
            "notification-tray",
            "notification-tray-view-all",
            "nav.overview",
        ),
        ("setup-banner", "finish-setup", "nav.setup"),
        ("run", "breadcrumb-run-task", "task.open"),
        ("loops", "flow-zoom-in", "flow.zoom-in"),
        ("loops", "flow-zoom-out", "flow.zoom-out"),
        ("loops", "flow-zoom-fit", "flow.fit"),
    ];
    let script = Owner::Script("acme".to_owned());
    for (scene, control, id) in controls {
        let (mut rt, mut sent) = open(scene, Value::Null);
        rt.state.server.url = Some("http://127.0.0.1:4000".to_owned());
        let id = CommandId::try_from(id.to_owned()).expect("id");
        let refresh = |state: &mut AppState| state.send(AppCommand::RefreshAll);
        rt.state
            .commands
            .register_for(script.clone(), Command::new(id, "", move |s, _| refresh(s)));
        rt.invalidate();
        frame(&mut rt);
        let route = rt.state.route.clone();
        rt.click(control);
        assert!(refreshed(&mut sent), "{scene}: {control}");
        assert_eq!(rt.state.route, route, "{scene}: {control}");
    }
}

/// Catches a dismissal that only a pointer can reach: triage by one key.
#[test]
fn a_bound_key_dismisses_the_first_entry_that_allows_it() {
    let dismissed = |sent: &mut Sent| {
        let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
        sent.find_map(|cmd| match cmd {
            AppCommand::DismissNeed { id, revision } => Some((id, revision)),
            _ => None,
        })
    };
    let entries = |rt: &mut Runtime<AppState>| {
        let need = |id: &str, allowed: bool| {
            NeedView::from_raw(json!({
                "_tag": "RunFailureNeed", "id": id, "runId": id,
                "attention": { "id": id, "revision": "7" },
                "can": { "dismissNeed": { "allowed": allowed } },
            }))
        };
        let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
            panic!("overview")
        };
        *needs_you = vec![need("kept", false), need("stale", true)];
        rt.invalidate();
        frame(rt);
    };
    let (mut rt, mut sent) = open("overview", json!({ "e": "need.dismiss" }));
    entries(&mut rt);
    press(&mut rt, letter("e"));
    let by_key = dismissed(&mut sent);
    assert_eq!(by_key, Some(("stale".to_owned(), "7".to_owned())));

    let (mut rt, mut sent) = open("overview", Value::Null);
    entries(&mut rt);
    rt.click("need-dismiss-stale");
    assert_eq!(dismissed(&mut sent), by_key);
}

/// Catches a command that signs out at once, and one that asks over the sign-in screen.
#[test]
fn a_key_archives_the_open_conversation_or_the_one_it_names() {
    let keymap = json!({
        "mod+j": "conversation.archive",
        "mod+e": "conversation.archive:conv-2",
        "mod+u": "conversation.toggle-filter:unread",
        "mod+i": "conversation.toggle-filter:open",
    });
    let (mut rt, mut sent) = open("conversations", keymap);
    let mut archives = |rt: &mut Runtime<AppState>, key| {
        press(rt, shortcut(key));
        let sent = sent_commands(&mut sent).into_iter();
        let mut ids = sent.filter_map(|command| match command {
            AppCommand::SetConversationArchived {
                conversation_id,
                archived: true,
            } => Some(conversation_id),
            _ => None,
        });
        ids.next()
    };
    assert_eq!(archives(&mut rt, 'j').as_deref(), Some("conv-1"));
    assert_eq!(archives(&mut rt, 'e').as_deref(), Some("conv-2"));
    archives(&mut rt, 'u');
    assert!(rt.state.conversation_ui.filter.unread);
    assert!(
        rt.state
            .has_error_toast("conversation.toggle-filter can't use the target \"open\"")
    );
}

#[test]
fn signing_out_by_key_asks_first() {
    let (mut rt, mut sent) = open("sidebar", json!({ "mod+u": "account.sign-out" }));
    press(&mut rt, shortcut('u'));
    assert!(rt.find("sign-out-confirm-btn").is_some());
    let signed_out = |sent: &mut Sent| {
        let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
        sent.any(|cmd| matches!(cmd, AppCommand::SignOut { .. }))
    };
    assert!(!signed_out(&mut sent));
    press(&mut rt, KeyEvent::from(Key::Escape));

    rt.state.signed_out = true;
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, shortcut('u'));
    assert!(!rt.state.sign_out_confirm_open);
}

/// Catches a key that is dead for a member who can only manage their tokens.
#[test]
fn a_key_opens_tokens_without_access_to_a_project() {
    let (mut rt, _sent) = open("no-project-access", json!({ "mod+u": "nav.tokens" }));
    press(&mut rt, shortcut('u'));
    assert_eq!(rt.state.route, Route::Tokens);
}

/// Catches a link that goes dead because the palette leaves its page out: the pages of a project
/// that Overview doesn't list, and the instance's pages during setup.
#[test]
fn a_page_links_to_its_neighbours_where_overview_lists_none() {
    let (mut rt, _sent) = open("board", Value::Null);
    let board = Route::Board {
        project: "acme/app".to_owned(),
    };
    rt.update(|state, _| {
        state.navigate(Route::Tasks {
            project: "acme/app".to_owned(),
        });
    });
    frame(&mut rt);
    let crumb = rt
        .elements()
        .into_iter()
        .find(|e| e.role == "button" && e.path.contains("breadcrumbs-"));
    rt.click(&crumb.expect("project").path);
    assert_eq!(rt.state.route, board);

    let (mut rt, _sent) = open("setup-banner", Value::Null);
    let upgrade = json!({ "_tag": "UpgradeDrainNeed", "id": "upgrade" });
    let Some(FactoryOverview::NeedsSetup {
        needs_you,
        web_pages,
        ..
    }) = &mut rt.state.overview
    else {
        panic!("setup")
    };
    *web_pages = "all".to_owned();
    needs_you.push(NeedView::from_raw(upgrade));
    rt.invalidate();
    frame(&mut rt);
    rt.click("need-open-settings-upgrade");
    assert_eq!(rt.state.route, Route::InstanceSettings);
    rt.update(|state, tx| {
        state.navigate(Route::WorkerDetail {
            worker: "local".to_owned(),
        });
        assert!(state.run_command("nav.workers", tx));
    });
    assert_eq!(rt.state.route, Route::Workers);
}

/// Catches a zoom that builds the page again on each press, and a palette that then stays open
/// after it ran one.
#[test]
fn a_zoom_moves_only_the_camera_and_still_closes_the_palette() {
    let (mut rt, _sent) = open("loops", Value::Null);
    rt.check_live_only(false);
    let zoom = rt.state.loops_ui.zoom;
    let commits = rt.stats.commits;
    rt.key(letter("-"));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.loops_ui.zoom < zoom);
    assert_eq!(rt.stats.commits, commits);

    press(&mut rt, shortcut('k'));
    rt.state.palette_query = TextEdit::new("Zoom in");
    rt.state.palette_query.focused = true;
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, KeyEvent::from(Key::Enter));
    assert_eq!(rt.state.loops_ui.zoom, zoom);
    assert!(rt.find("command-palette-panel").is_none());
}

/// Catches a link in a page that swaps the pages at once, and a key that fades between them.
#[test]
fn a_link_in_a_page_fades_and_a_key_swaps_at_once() {
    let (mut rt, _sent) = open("needs-attention", json!({ "mod+u": "worker.open:local" }));
    let Some(FactoryOverview::Ready {
        needs_you,
        web_pages,
        ..
    }) = &mut rt.state.overview
    else {
        panic!("overview")
    };
    *web_pages = "all".to_owned();
    *needs_you = vec![NeedView::from_raw(json!({
        "_tag": "WorkerPausedNeed", "id": "paused", "worker": "local",
    }))];
    rt.invalidate();
    frame(&mut rt);
    let mut fades = |by_key: bool| {
        rt.update(|state, _| state.navigate(Route::Overview));
        frame(&mut rt);
        if by_key {
            rt.key(shortcut('u'));
        } else {
            rt.click("need-open-worker-paused");
        }
        rt.frame(1.0 / 60.0);
        assert!(matches!(rt.state.route, Route::WorkerDetail { .. }));
        let mut elements = rt.elements().into_iter();
        elements.any(|e| e.exiting && e.path.contains("overview-content"))
    };
    assert!(fades(false));
    assert!(!fades(true));
}

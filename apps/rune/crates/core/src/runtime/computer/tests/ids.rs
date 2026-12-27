use super::*;
use crate::runtime::computer::ids::ComputerIds;

/// Catches a computer that comes back by itself after a member removed it while the app was closed,
/// and one that its member can't add again.
#[test]
fn a_computer_removed_while_the_app_was_closed_returns_only_when_its_member_asks() {
    let folder = TempDir::new().expect("temp dir");
    let old = first_id_in(&folder);
    fs::write(folder.path().join("removed-id"), format!("tok-work {old}")).expect("write");
    let start = |folder| {
        App::launch(
            folder,
            Launch {
                connections: json!([connection("work", ORIGIN, true)]),
                ..Launch::default()
            },
        )
    };
    let is_off = |app: &App| {
        // A start also checks the agents, which decide where the next conversation runs.
        let removed = app.wait("the removal", |computer| {
            computer.removed && computer.check.reports.is_some()
        });
        assert!(!removed.settings.enabled);
        assert_eq!(removed.id, old);
    };
    let app = start(folder);
    is_off(&app);
    assert_eq!(app.links(1).len(), 1);

    // The app stopped before it saved the switch, so the file still has it on.
    let app = start(app.quit());
    is_off(&app);
    assert_eq!(app.links(2).len(), 2);

    app.send(ComputerCommand::SetEnabled(true));
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert!(!back.removed);
    assert_ne!(back.id, old);

    // The member removes this computer here, and then turns the switch on again.
    app.write("removed-id", &format!("tok-work {}", back.id));
    app.send(ComputerCommand::SetEnabled(false));
    app.wait("no link", |computer| computer.link == LinkState::Off);
    app.send(ComputerCommand::SetEnabled(true));
    let again = app.wait("the next link", |computer| {
        computer.link == LinkState::Connected
    });
    assert!(again.settings.enabled);
    assert_ne!(again.id, back.id);
}

fn first_id_in(folder: &TempDir) -> String {
    let ids = ComputerIds::open(&paths_in(folder.path()));
    ids.first().expect("an ID").to_owned()
}

/// Catches a new ID that also replaces the one of another member on the same instance, which stops
/// their link and strands their conversations, and one that its connection loses.
#[test]
fn a_new_id_is_only_for_the_connection_whose_member_asked() {
    let folder = TempDir::new().expect("temp dir");
    let old = first_id_in(&folder);
    let launch = || Launch {
        connections: json!([
            connection("work", ORIGIN, true),
            connection("twin", ORIGIN, true)
        ]),
        ..Launch::default()
    };
    fs::write(folder.path().join("removed-id"), format!("tok-work {old}")).expect("write");
    let app = App::launch(folder, launch());
    app.wait("the removal", |computer| computer.removed);
    let twin = app.pid(ORIGIN);

    app.send(ComputerCommand::SetEnabled(true));
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_ne!(back.id, old);
    app.send(ComputerCommand::DeclineOffer);
    app.wait("the next change", |computer| computer.settings.answered);
    assert!(is_alive(&twin));
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    // The instance refuses the old ID once more before the app takes a new one.
    let started = app.ids(4);
    assert_eq!(started.last(), Some(&link("tok-work", &back.id)));
    let of_twin = started.iter().filter(|(token, _)| token == "tok-twin");
    assert_eq!(of_twin.count(), 1);

    let before = started.len();
    let app = App::launch(app.quit(), launch());
    let mut again = app.ids(before + 2).split_off(before);
    again.sort();
    assert_eq!(again, [link("tok-twin", &old), link("tok-work", &back.id)]);

    // An edit by hand gives the connection another ID.
    app.names_saved();
    app.edit(&json!([
        connection("office", ORIGIN, true),
        connection("twin", ORIGIN, true)
    ]));
    let moved = app.ids(before + 3).split_off(before + 2);
    assert_eq!(moved, [link("tok-work", &back.id)]);
}

/// Catches a link under a new ID that isn't in the file, whose conversations nobody can continue
/// after the next start, and one that stops another member's link over it.
#[test]
fn a_new_id_starts_no_link_until_it_is_saved() {
    let folder = TempDir::new().expect("temp dir");
    let old = first_id_in(&folder);
    let launch = |id: &str| Launch {
        connections: json!([
            connection(id, ORIGIN, true),
            connection("twin", ORIGIN, true)
        ]),
        ..Launch::default()
    };
    fs::write(folder.path().join("removed-id"), format!("tok-work {old}")).expect("write");
    let app = App::launch(folder, launch("work"));
    app.wait("the removal", |computer| computer.removed);
    let twin = app.pid(ORIGIN);

    // No file can take the place of a folder, not even for root.
    let file = paths_in(app.folder.path())
        .data_dir
        .join("computer-ids.json");
    let no_id = LinkState::NoId { file: file.clone() };
    fs::create_dir(&file).expect("a folder");
    app.send(ComputerCommand::SetEnabled(true));
    let shown = app.wait("the problem", |computer| computer.link == no_id);
    assert!(shown.settings.enabled && !shown.removed);
    assert_eq!(shown.id, "");
    app.send(ComputerCommand::Check { again: true });
    app.send(ComputerCommand::SetName("Desk".to_owned()));
    let still = app.wait("the name", |computer| computer.name() == "Desk");
    assert_eq!(still.link, no_id);

    fs::remove_dir(&file).expect("remove");
    app.send(ComputerCommand::Check { again: true });
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_ne!(back.id, old);
    let of_work: Vec<_> = app.ids(4).into_iter().map(|(_, id)| id).collect();
    assert_eq!(of_work.iter().filter(|id| **id == back.id).count(), 1);

    // An edit by hand gives the connection another ID while the file can't be saved.
    fs::remove_file(&file).expect("remove");
    fs::create_dir(&file).expect("a folder");
    app.edit(&launch("office").connections);
    app.wait("the problem", |computer| computer.link == no_id);
    fs::remove_dir(&file).expect("remove");
    app.send(ComputerCommand::Check { again: true });
    let moved = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_eq!(moved.id, back.id);
    assert!(is_alive(&twin));

    let before = app.ids(5).len();
    let app = App::launch(app.quit(), launch("office"));
    let again = app.ids(before + 2).split_off(before);
    assert!(again.contains(&("tok-office".to_owned(), back.id)));
}

/// Catches a retry that replaces a file which a member repaired or restored since the failed save,
/// which strands the conversations of the connections in it.
#[test]
fn a_retried_save_keeps_the_ids_that_are_in_the_file_by_then() {
    const RESTORED: &str = "00000000-0000-4000-8000-000000000022";
    let folder = TempDir::new().expect("temp dir");
    let old = first_id_in(&folder);
    fs::write(folder.path().join("removed-id"), format!("tok-work {old}")).expect("write");
    let file = ids_file(folder.path());
    let app = App::launch(
        folder,
        Launch {
            connections: json!([
                connection("work", ORIGIN, true),
                connection("twin", ORIGIN, true)
            ]),
            ..Launch::default()
        },
    );
    app.wait("the removal", |computer| computer.removed);
    fs::create_dir(&file).expect("a folder");
    app.send(ComputerCommand::SetEnabled(true));
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);
    fs::remove_dir(&file).expect("remove");

    let another = json!({ "work": RESTORED }).to_string();
    for (name, text) in [("Desk", r#"{"work":"damaged"}"#), ("Attic", &another)] {
        fs::write(&file, text).expect("write");
        app.send(ComputerCommand::Check { again: true });
        app.send(ComputerCommand::SetName(name.to_owned()));
        let still = app.wait("the name", |computer| computer.name() == name);
        assert_eq!(still.link, no_id, "{text}");
        assert_eq!(fs::read_to_string(&file).expect("the file"), text);
    }

    fs::write(&file, json!({ "twin": RESTORED }).to_string()).expect("write");
    app.send(ComputerCommand::Check { again: true });
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_eq!(
        saved_ids(&file),
        json!({ "twin": RESTORED, "work": back.id })
    );
    // The instance refused the old ID of work twice before the save failed.
    let mut started = app.ids(5).split_off(3);
    started.sort();
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    assert_eq!(
        started,
        [link("tok-twin", RESTORED), link("tok-work", &back.id)]
    );
}

fn ids_file(root: &Path) -> PathBuf {
    paths_in(root).data_dir.join("computer-ids.json")
}

fn saved_ids(file: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(file).expect("the file")).expect("the IDs")
}

/// Catches connections that take each other's ID, or the one of this installation, when the app
/// quits before it can save their new names, and a sign-in that brings a replaced ID back later.
#[test]
fn renamed_connections_keep_their_ids_when_the_app_quits_before_it_saves_them() {
    const RENEWED: &str = "00000000-0000-4000-8000-000000000022";
    const LATER: &str = "00000000-0000-4000-8000-000000000033";
    let folder = TempDir::new().expect("temp dir");
    let old = first_id_in(&folder);
    let file = ids_file(folder.path());
    let before = json!({ "work": RENEWED }).to_string();
    fs::write(&file, &before).expect("write");
    let app = App::launch(
        folder,
        Launch {
            connections: json!([
                connection("work", ORIGIN, true),
                connection("twin", OTHER_ORIGIN, true)
            ]),
            ..Launch::default()
        },
    );
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    app.names_saved();

    fs::remove_file(&file).expect("remove");
    fs::create_dir(&file).expect("a folder");
    // The other connection takes the name that this one had.
    let connections = json!([
        connection("work", OTHER_ORIGIN, true),
        connection("office", ORIGIN, true)
    ]);
    app.edit(&connections);
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);

    let start = |app: App| {
        let started = app.ids(2).len();
        let store = Some(app.store.clone());
        let launch = Launch {
            connections: connections.clone(),
            store,
            ..Launch::default()
        };
        let app = App::launch(app.quit(), launch);
        let mut again = app.ids(started + 2).split_off(started);
        again.sort();
        (app, again)
    };
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    fs::remove_dir(&file).expect("remove");
    fs::write(&file, before).expect("write");
    let (app, started) = start(app);
    assert_eq!(started, [link("tok-twin", &old), link("tok-work", RENEWED)]);
    assert_eq!(saved_ids(&file)["office"], RENEWED);

    fs::write(&file, json!({ "office": LATER }).to_string()).expect("write");
    let (_app, started) = start(app);
    assert_eq!(started, [link("tok-twin", &old), link("tok-work", LATER)]);
}

const PENDING: &str = "00000000-0000-4000-8000-000000000022";
const RESTORED: &str = "00000000-0000-4000-8000-000000000033";

const OF_TWIN: &str = "00000000-0000-4000-8000-000000000044";

/// Starts the connections `work` and `twin` with the later `ids`, applies `edits` to `config.json`
/// while the app can't save the IDs, and quits. Returns the folder, where nothing is in the way of
/// the file anymore.
fn quit_with_unsaved_ids(ids: &Value, edits: &[Value]) -> (TempDir, Arc<MemorySecretStore>) {
    let folder = TempDir::new().expect("temp dir");
    let file = ids_file(folder.path());
    fs::create_dir_all(file.parent().expect("folder")).expect("data dir");
    fs::write(&file, ids.to_string()).expect("write");
    let connections = json!([
        connection("work", ORIGIN, true),
        connection("twin", OTHER_ORIGIN, true)
    ]);
    let app = App::launch(
        folder,
        Launch {
            connections,
            ..Launch::default()
        },
    );
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    app.names_saved();

    fs::remove_file(&file).expect("remove");
    fs::create_dir(&file).expect("a folder");
    for connections in edits {
        app.edit(connections);
        let id = connections[0]["id"].as_str();
        app.wait("the problem", |computer| {
            computer.connection_id.as_deref() == id
                && computer.link == LinkState::NoId { file: file.clone() }
        });
    }
    let store = app.store.clone();
    let folder = app.quit();
    fs::remove_dir(&file).expect("remove");
    fs::remove_file(folder.path().join("started")).expect("remove");
    (folder, store)
}

/// Catches a start that finishes an earlier rename over an ID which a member restored while the app
/// was closed, which strands the conversations of that ID.
#[test]
fn a_rename_from_an_earlier_start_keeps_the_ids_that_are_in_the_file_by_then() {
    let connections = json!([
        connection("office", ORIGIN, true),
        connection("twin", OTHER_ORIGIN, true)
    ]);
    for restored in [json!({ "office": RESTORED }), json!({ "work": RESTORED })] {
        let of_work = json!({ "work": PENDING });
        let (mut folder, store) =
            quit_with_unsaved_ids(&of_work, std::slice::from_ref(&connections));
        let file = ids_file(folder.path());
        let no_id = LinkState::NoId { file: file.clone() };
        let text = restored.to_string();
        fs::write(&file, &text).expect("write");
        let launch = || Launch {
            connections: connections.clone(),
            store: Some(store.clone()),
            ..Launch::default()
        };
        // The next start has the same conflict.
        for start in 1..=2 {
            let app = App::launch(folder, launch());
            app.wait("the problem", |computer| computer.link == no_id);
            app.send(ComputerCommand::Check { again: true });
            app.send(ComputerCommand::SetName(format!("Desk {start}")));
            let still = app.wait("the name", |computer| {
                computer.name() == format!("Desk {start}")
            });
            assert_eq!(still.link, no_id, "{text}");
            assert_eq!(fs::read_to_string(&file).expect("the file"), text);
            let started = app.ids(start);
            assert!(started.iter().all(|(token, _)| token == "tok-twin"));
            folder = app.quit();
        }

        let app = App::launch(folder, launch());
        app.wait("the problem", |computer| computer.link == no_id);
        fs::remove_file(&file).expect("remove");
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        assert_eq!(back.id, PENDING, "{text}");
        assert_eq!(saved_ids(&file)["office"], PENDING);
    }
}

/// Catches a member who undoes a rename that the app couldn't save, whose link then starts under an
/// ID that the file no longer has, and that is gone after the next start.
#[test]
fn an_undone_rename_starts_no_link_under_an_id_that_the_file_no_longer_has() {
    let work = json!([connection("work", ORIGIN, true)]);
    // Without an entry, the connection has the ID of this installation.
    for (ids, disconnects) in [
        (json!({ "work": PENDING }), false),
        (json!({ "work": PENDING }), true),
        (json!({}), false),
        (json!({}), true),
    ] {
        let case = format!("{ids}, {disconnects}");
        let folder = TempDir::new().expect("temp dir");
        let first = first_id_in(&folder);
        let old = ids["work"].as_str().unwrap_or(&first).to_owned();
        let file = ids_file(folder.path());
        let no_id = LinkState::NoId { file: file.clone() };
        fs::write(&file, ids.to_string()).expect("write");
        let launch = |store| Launch {
            connections: work.clone(),
            store,
            ..Launch::default()
        };
        let app = App::launch(folder, launch(None));
        app.wait("the link", |computer| computer.link == LinkState::Connected);
        app.names_saved();

        fs::remove_file(&file).expect("remove");
        fs::create_dir(&file).expect("a folder");
        app.edit(&json!([connection("office", ORIGIN, true)]));
        app.wait("the problem", |computer| computer.link == no_id);
        fs::remove_dir(&file).expect("remove");
        let restored = json!({ "work": RESTORED }).to_string();
        fs::write(&file, &restored).expect("write");
        app.send(ComputerCommand::Check { again: true });
        app.send(ComputerCommand::SetName("Desk".to_owned()));
        let still = app.wait("the name", |computer| computer.name() == "Desk");
        assert_eq!(still.link, no_id, "{case}");

        app.edit(&work);
        let undone = app.wait("the old name", |computer| {
            computer.connection_id.as_deref() == Some("work")
        });
        assert_eq!(undone.link, no_id, "{case}");
        let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
        let before = link("tok-work", &old);
        let store = app.store.clone();
        let app = App::launch(app.quit(), launch(Some(store.clone())));
        app.wait("the problem", |computer| computer.link == no_id);
        assert_eq!(app.ids(1), std::slice::from_ref(&before), "{case}");
        assert_eq!(fs::read_to_string(&file).expect("the file"), restored);

        if disconnects {
            assert!(app.handle.send(AppCommand::SignOut {
                revoke_remote: false
            }));
            app.wait("the ID", |computer| computer.link == LinkState::Off);
            save_token(&store, "work", ORIGIN, "tok-again");
            let app = App::launch(app.quit(), launch(Some(store)));
            assert_eq!(app.ids(2), [before, link("tok-again", RESTORED)], "{case}");
        } else {
            fs::write(&file, "{}").expect("write");
            app.send(ComputerCommand::Check { again: true });
            app.wait("the link", |computer| computer.link == LinkState::Connected);
            assert_eq!(app.ids(2), [before.clone(), before], "{case}");
            assert_eq!(saved_ids(&file), ids, "{case}");
        }
    }
}

/// Catches a retry that makes only a part of a rename, because the file had the other part at the
/// start. Two connections then have one ID after a member restores a backup.
#[test]
fn a_retried_rename_checks_both_names_in_a_file_that_was_restored_since() {
    let connections = json!([
        connection("office", ORIGIN, true),
        // This connection takes the name that the other one had.
        connection("work", OTHER_ORIGIN, true)
    ]);
    let of_work = json!({ "work": PENDING });
    let (folder, store) = quit_with_unsaved_ids(&of_work, std::slice::from_ref(&connections));
    let old = first_id_in(&folder);
    let file = ids_file(folder.path());
    fs::write(&file, json!({ "office": RESTORED }).to_string()).expect("write");
    let app = App::launch(
        folder,
        Launch {
            connections,
            store: Some(store),
            ..Launch::default()
        },
    );
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);

    fs::write(&file, json!({ "work": PENDING }).to_string()).expect("write");
    app.send(ComputerCommand::Check { again: true });
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_eq!(saved_ids(&file), json!({ "office": PENDING }));
    let mut started = app.ids(2);
    started.sort();
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    assert_eq!(started, [link("tok-twin", &old), link("tok-work", PENDING)]);
}

/// Catches a conflict that a member can't settle in favor of the file, one that returns with the next
/// start, and one that settles with the conflict of another connection.
#[test]
fn disconnecting_settles_a_conflict_with_the_id_in_the_file() {
    let connections = json!([
        connection("office", ORIGIN, true),
        connection("studio", OTHER_ORIGIN, true)
    ]);
    let ids = json!({ "work": PENDING, "twin": OF_TWIN });
    let (folder, store) = quit_with_unsaved_ids(&ids, std::slice::from_ref(&connections));
    let file = ids_file(folder.path());
    let text = json!({ "office": RESTORED, "studio": PENDING }).to_string();
    fs::write(&file, &text).expect("write");
    let launch = || Launch {
        connections: connections.clone(),
        store: Some(store.clone()),
        ..Launch::default()
    };
    let app = App::launch(folder, launch());
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);
    assert!(app.handle.send(AppCommand::SignOut {
        revoke_remote: false
    }));
    let settled = app.wait("the ID", |computer| computer.link == LinkState::Off);
    assert_eq!(settled.id, RESTORED);

    save_token(&store, "office", ORIGIN, "tok-again");
    let app = App::launch(app.quit(), launch());
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    assert_eq!(app.ids(1), [link("tok-again", RESTORED)]);
    assert_eq!(fs::read_to_string(&file).expect("the file"), text);

    fs::write(&file, json!({ "office": RESTORED }).to_string()).expect("write");
    app.send(ComputerCommand::Check { again: true });
    let started = app.ids(2);
    assert_eq!(started[1], link("tok-twin", OF_TWIN));
}

/// Catches a settled conflict that also gives up the new name of another connection, whose link then
/// starts under the ID of this installation or of the settled connection.
#[test]
fn settling_a_conflict_leaves_the_ids_of_other_connections_alone() {
    let edit = |work: &str, twin: &str| {
        json!([
            connection(work, ORIGIN, true),
            connection(twin, OTHER_ORIGIN, true)
        ])
    };
    let both = json!({ "work": PENDING, "twin": OF_TWIN });
    let backup = json!({ "work": PENDING, "twin": OF_TWIN, "office": RESTORED });
    for (ids, connections, restored, saved) in [
        (
            &both,
            edit("office", "studio"),
            backup.clone(),
            json!({ "work": PENDING, "office": RESTORED, "studio": OF_TWIN }),
        ),
        // The settled connection had the ID of this installation.
        (
            &json!({ "twin": OF_TWIN }),
            edit("office", "studio"),
            json!({ "twin": OF_TWIN, "office": RESTORED }),
            json!({ "office": RESTORED, "studio": OF_TWIN }),
        ),
        (
            &both,
            edit("office", "work"),
            backup,
            json!({ "office": RESTORED, "work": OF_TWIN }),
        ),
        // The file has the other ID under the old name.
        (
            &both,
            edit("office", "work"),
            json!({ "work": RESTORED, "twin": OF_TWIN }),
            json!({ "office": RESTORED, "work": OF_TWIN }),
        ),
        (
            &both,
            edit("twin", "work"),
            json!({ "work": PENDING, "twin": RESTORED }),
            json!({ "twin": RESTORED, "work": OF_TWIN }),
        ),
    ] {
        let case = format!("{connections} with {restored}");
        let (folder, store) = quit_with_unsaved_ids(ids, std::slice::from_ref(&connections));
        let file = ids_file(folder.path());
        fs::write(&file, restored.to_string()).expect("write");
        let launch = || Launch {
            connections: connections.clone(),
            store: Some(store.clone()),
            ..Launch::default()
        };
        let app = App::launch(folder, launch());
        let no_id = LinkState::NoId { file: file.clone() };
        app.wait("the problem", |computer| computer.link == no_id);
        assert!(app.handle.send(AppCommand::SignOut {
            revoke_remote: false
        }));
        let settled = app.wait("the ID", |computer| computer.link == LinkState::Off);
        assert_eq!(settled.id, RESTORED, "{case}");
        let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
        assert_eq!(app.ids(1), [link("tok-twin", OF_TWIN)], "{case}");
        assert_eq!(saved_ids(&file), saved, "{case}");

        let open = connections[0]["id"].as_str().expect("an ID");
        save_token(&store, open, ORIGIN, "tok-again");
        let app = App::launch(app.quit(), launch());
        let mut again = app.ids(3).split_off(1);
        again.sort();
        let kept = [link("tok-again", RESTORED), link("tok-twin", OF_TWIN)];
        assert_eq!(again, kept, "{case}");
    }
}

/// Catches a rename that the app forgets because it can't read the IDs at that time, which strands
/// the conversations of the connections, and one that it makes twice.
#[test]
fn renamed_connections_keep_their_ids_when_the_app_cannot_read_them() {
    let before = json!([
        connection("work", ORIGIN, true),
        connection("twin", OTHER_ORIGIN, true)
    ]);
    // The connections swap their names, and then one of them gets another one.
    let swapped = json!([
        connection("twin", ORIGIN, true),
        connection("work", OTHER_ORIGIN, true)
    ]);
    let after = json!([
        connection("office", ORIGIN, true),
        connection("work", OTHER_ORIGIN, true)
    ]);
    for damaged in ["computer-id", "computer-ids.json"] {
        for restarts in [false, true] {
            let folder = TempDir::new().expect("temp dir");
            let first = first_id_in(&folder);
            let file = ids_file(folder.path());
            let ids = json!({ "work": PENDING, "twin": RESTORED }).to_string();
            fs::write(&file, &ids).expect("write");
            let unusable = file.with_file_name(damaged);
            fs::write(&unusable, "damaged").expect("write");
            let launch = |connections: &Value, store| Launch {
                connections: connections.clone(),
                store,
                ..Launch::default()
            };
            let mut app = App::launch(folder, launch(&before, None));
            let no_id = LinkState::NoId {
                file: unusable.clone(),
            };
            app.wait("the problem", |computer| computer.link == no_id);
            for connections in [&swapped, &after] {
                app.edit(connections);
                let id = connections[0]["id"].as_str();
                app.wait("the new name", |computer| {
                    computer.connection_id.as_deref() == id && computer.link == no_id
                });
            }

            let good = if damaged == "computer-id" {
                &first
            } else {
                &ids
            };
            let store = app.store.clone();
            if restarts {
                let folder = app.quit();
                fs::write(&unusable, good).expect("write");
                app = App::launch(folder, launch(&after, Some(store.clone())));
            } else {
                fs::write(&unusable, good).expect("write");
                app.send(ComputerCommand::Check { again: true });
            }
            let mut started = app.ids(2);
            started.sort();
            let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
            let kept = [link("tok-twin", RESTORED), link("tok-work", PENDING)];
            assert_eq!(started, kept, "{damaged}, {restarts}");
            let saved = json!({ "office": PENDING, "work": RESTORED });
            assert_eq!(saved_ids(&file), saved, "{damaged}, {restarts}");

            let app = App::launch(app.quit(), launch(&after, Some(store)));
            let mut again = app.ids(4).split_off(2);
            again.sort();
            assert_eq!(again, kept, "{damaged}, {restarts}");
        }
    }
}

/// Catches a rename from the time when the app couldn't read the IDs that replaces an ID which the
/// file has for the new name, and one that takes that ID over.
#[test]
fn a_rename_of_an_unread_id_does_not_replace_another_one() {
    for (restored, of_work) in [
        (
            json!({ "office": RESTORED, "work": PENDING }),
            Some(PENDING),
        ),
        // The connection has the ID of this installation.
        (json!({ "office": RESTORED }), None),
    ] {
        let folder = TempDir::new().expect("temp dir");
        let first = first_id_in(&folder);
        let file = ids_file(folder.path());
        fs::write(&file, "damaged").expect("write");
        let app = App::launch(
            folder,
            Launch {
                connections: json!([connection("work", ORIGIN, true)]),
                ..Launch::default()
            },
        );
        let no_id = LinkState::NoId { file: file.clone() };
        app.wait("the problem", |computer| computer.link == no_id);
        app.edit(&json!([connection("office", ORIGIN, true)]));
        app.wait("the new name", |computer| {
            computer.connection_id.as_deref() == Some("office") && computer.link == no_id
        });

        let text = restored.to_string();
        fs::write(&file, &text).expect("write");
        app.send(ComputerCommand::Check { again: true });
        app.send(ComputerCommand::SetName("Desk".to_owned()));
        let still = app.wait("the name", |computer| computer.name() == "Desk");
        assert_eq!(still.link, no_id, "{text}");
        assert_eq!(fs::read_to_string(&file).expect("the file"), text);

        fs::write(&file, "{}").expect("write");
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        let kept = of_work.unwrap_or(&first);
        assert_eq!(back.id, kept, "{text}");
        assert_eq!(app.ids(1), [("tok-work".to_owned(), kept.to_owned())]);
    }
}

/// Catches a connection with the ID of this installation that takes over an ID in the file with its
/// new name, whether a removed connection left it there or a member restored it since.
#[test]
fn a_renamed_connection_keeps_the_id_of_this_installation() {
    for restored_since in [false, true] {
        let folder = TempDir::new().expect("temp dir");
        let first = first_id_in(&folder);
        let file = ids_file(folder.path());
        let ids = json!({ "office": RESTORED }).to_string();
        if !restored_since {
            fs::write(&file, &ids).expect("write");
        }
        let app = App::launch(
            folder,
            Launch {
                connections: json!([connection("work", ORIGIN, true)]),
                ..Launch::default()
            },
        );
        app.wait("the link", |computer| computer.link == LinkState::Connected);
        app.names_saved();
        if restored_since {
            fs::write(&file, &ids).expect("write");
        }
        app.edit(&json!([connection("office", ORIGIN, true)]));
        if restored_since {
            // The app never saw this ID, so the member has to choose.
            let no_id = LinkState::NoId { file: file.clone() };
            app.wait("the problem", |computer| computer.link == no_id);
            fs::remove_file(&file).expect("remove");
            app.send(ComputerCommand::Check { again: true });
        }
        let link = ("tok-work".to_owned(), first);
        assert_eq!(app.ids(2), [link.clone(), link], "{restored_since}");
    }
}

/// Catches two connections with one ID, when a start makes the first of two renames too.
#[test]
fn a_start_finishes_only_the_last_of_two_renames() {
    let edit = |name: &str| {
        json!([
            connection(name, ORIGIN, true),
            // This connection takes the name that the first edit frees.
            connection("work", OTHER_ORIGIN, true)
        ])
    };
    let (folder, store) =
        quit_with_unsaved_ids(&json!({ "work": PENDING }), &[edit("office"), edit("desk")]);
    let file = ids_file(folder.path());
    let old = first_id_in(&folder);
    fs::write(&file, json!({ "work": PENDING }).to_string()).expect("write");
    let mut connections = edit("desk");
    // The connection that took the freed name is the first one that the app reads.
    connections.as_array_mut().expect("connections").reverse();
    let app = App::launch(
        folder,
        Launch {
            connections,
            store: Some(store),
            ..Launch::default()
        },
    );
    let mut started = app.ids(2);
    started.sort();
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    assert_eq!(started, [link("tok-twin", &old), link("tok-work", PENDING)]);
    assert_eq!(saved_ids(&file), json!({ "desk": PENDING }));
}

/// Catches an app that takes another ID while it can't read its own, which adds a removed computer
/// again, and one that doesn't recover once the file is back or deleted.
#[test]
fn an_unusable_id_starts_no_link_until_the_file_works() {
    for (name, damaged) in [
        ("computer-id", "damaged"),
        ("computer-ids.json", "damaged"),
        ("computer-ids.json", r#"{"work":"damaged"}"#),
    ] {
        let folder = TempDir::new().expect("temp dir");
        let id = first_id_in(&folder);
        let file = paths_in(folder.path()).data_dir.join(name);
        fs::write(&file, damaged).expect("write");
        let app = App::launch(
            folder,
            Launch {
                connections: json!([connection("work", ORIGIN, true)]),
                ..Launch::default()
            },
        );
        let no_id = LinkState::NoId { file: file.clone() };
        let shown = app.wait("the problem", |computer| computer.link == no_id);
        assert!(shown.settings.enabled, "{name}");
        assert_eq!(fs::read_to_string(&file).expect("the file"), damaged);

        // Nobody can read a folder as a file, not even root.
        fs::remove_file(&file).expect("remove");
        fs::create_dir(&file).expect("a folder");
        app.send(ComputerCommand::Check { again: true });
        app.wait("a check", |computer| computer.check.running);
        app.send(ComputerCommand::SetEnabled(true));
        app.send(ComputerCommand::DeclineOffer);
        let still = app.wait("the answer", |computer| computer.settings.answered);
        assert_eq!(still.link, no_id, "{name}");
        assert!(!app.folder.path().join("started").exists(), "{name}");

        fs::remove_dir(&file).expect("remove");
        if name == "computer-id" {
            fs::write(&file, &id).expect("write");
        }
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        assert_eq!(back.id == id, name == "computer-id", "{name}");
    }
}

/// The new ID that waits until a member deletes a damaged `computer-ids.json`.
fn replacement_file(root: &Path) -> PathBuf {
    paths_in(root).data_dir.join("computer-id.new")
}

/// Changes the name of this computer, and waits for that. The app did all that a test asked for
/// before by then.
fn rename_to(app: &App, name: &str) -> ThisComputer {
    app.send(ComputerCommand::SetName(name.to_owned()));
    app.wait("the name", |computer| computer.name() == name)
}

/// Adds this computer again to the connection `work` after its removal, and damages the file with
/// its second ID while the app is closed. Returns the two IDs.
fn damage_a_second_id() -> (TempDir, [String; 2]) {
    let folder = TempDir::new().expect("temp dir");
    let removed = first_id_in(&folder);
    fs::write(
        folder.path().join("removed-id"),
        format!("tok-work {removed}"),
    )
    .expect("write");
    let app = App::launch(folder, work_and_twin());
    app.wait("the removal", |computer| computer.removed);
    app.send(ComputerCommand::SetEnabled(true));
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_ne!(back.id, removed);
    app.ids(4);
    let folder = app.quit();
    fs::write(ids_file(folder.path()), "damaged").expect("write");
    fs::remove_file(folder.path().join("started")).expect("remove");
    (folder, [removed, back.id])
}

fn work_and_twin() -> Launch {
    Launch {
        connections: json!([
            connection("work", ORIGIN, true),
            connection("twin", OTHER_ORIGIN, true)
        ]),
        ..Launch::default()
    }
}

/// Catches a computer that goes back to its first ID, which the instance removed, when its member
/// deletes the damaged file as Settings says. The switch then turns off. Also catches a damaged
/// replacement that takes the place of the first ID, which leaves this computer without one.
#[test]
fn deleting_the_damaged_file_gives_each_connection_a_new_id() {
    for (closed, replacement_works) in [(false, true), (true, true), (false, false)] {
        let case = format!("closed: {closed}, replacement works: {replacement_works}");
        let (folder, old) = damage_a_second_id();
        let file = ids_file(folder.path());
        let replacement = replacement_file(folder.path());
        let mut app = App::launch(folder, work_and_twin());
        let no_id = LinkState::NoId { file: file.clone() };
        app.wait("the problem", |computer| computer.link == no_id);
        let prepared = fs::read_to_string(&replacement).expect("the replacement");
        app.send(ComputerCommand::Check { again: true });
        assert_eq!(rename_to(&app, "Desk").link, no_id, "{case}");
        if !replacement_works {
            fs::write(&replacement, "damaged").expect("write");
        }
        if closed {
            let folder = app.quit();
            fs::remove_file(&file).expect("delete");
            app = App::launch(folder, work_and_twin());
        } else {
            fs::remove_file(&file).expect("delete");
            app.send(ComputerCommand::Check { again: true });
        }
        let next = app.wait("what follows", |computer| {
            computer.removed || computer.link == LinkState::Connected
        });
        assert!(!next.removed && next.settings.enabled, "{case}");
        assert!(!old.contains(&next.id), "{case}");
        assert_eq!(next.id == prepared, replacement_works, "{case}");
        let mut started = app.ids(2);
        started.sort();
        let link = |token: &str| (token.to_owned(), next.id.clone());
        assert_eq!(started, [link("tok-twin"), link("tok-work")], "{case}");

        // The ID stays with the next start.
        let app = App::launch(app.quit(), work_and_twin());
        let again = app.ids(4).split_off(2);
        assert!(again.iter().all(|(_, id)| *id == next.id), "{again:?}");
    }
}

/// Catches a link under the first ID, which the instance removed, or under a new ID that the next
/// start replaces, when the app can't make the replacement the first ID.
#[test]
fn a_replacement_that_cannot_take_its_place_starts_no_link() {
    // The app can write no file in the folder, or can't delete the replacement.
    for read_only in [true, false] {
        let (folder, old) = damage_a_second_id();
        let file = ids_file(folder.path());
        let replacement = replacement_file(folder.path());
        let app = App::launch(folder, work_and_twin());
        let no_id = LinkState::NoId { file: file.clone() };
        app.wait("the problem", |computer| computer.link == no_id);
        fs::remove_file(&file).expect("delete");
        let data_dir = file.parent().expect("folder");
        let set_mode = |mode| {
            fs::set_permissions(data_dir, fs::Permissions::from_mode(mode)).expect("set mode");
        };
        let unusable = if read_only {
            set_mode(0o500);
            // The user of the test, such as root, can write the file anyway.
            if fs::write(data_dir.join("probe"), "").is_ok() {
                continue;
            }
            file.with_file_name("computer-id")
        } else {
            fs::remove_file(&replacement).expect("remove");
            fs::create_dir(&replacement).expect("a folder");
            replacement.clone()
        };
        app.send(ComputerCommand::Check { again: true });
        let still = rename_to(&app, "Desk");
        assert_eq!(still.link, LinkState::NoId { file: unusable });
        assert!(still.settings.enabled && !still.removed);
        assert!(!app.folder.path().join("started").exists());

        if read_only {
            set_mode(0o700);
        } else {
            fs::remove_dir(&replacement).expect("remove");
        }
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        assert!(!old.contains(&back.id), "read-only: {read_only}");
        assert!(app.ids(2).iter().all(|(_, id)| *id == back.id));
    }
}

/// Catches a new ID, which strands the conversations of this computer, although its member restored
/// the damaged file: at once, or once the file is gone later, because the app kept the replacement
/// without a word when it couldn't delete it.
#[test]
fn a_restored_file_keeps_the_ids_also_when_it_is_deleted_later() {
    let folder = TempDir::new().expect("temp dir");
    let first = first_id_in(&folder);
    let file = ids_file(folder.path());
    let replacement = replacement_file(folder.path());
    fs::write(&file, "damaged").expect("write");
    let app = App::launch(folder, work_and_twin());
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);
    let folder = app.quit();

    fs::write(&file, json!({ "work": RESTORED }).to_string()).expect("write");
    let prepared = fs::read(&replacement).expect("the replacement");
    fs::remove_file(&replacement).expect("remove");
    // Nobody can delete a folder as a file, not even root.
    fs::create_dir(&replacement).expect("a folder");
    let app = App::launch(folder, work_and_twin());
    let stays = LinkState::NoId {
        file: replacement.clone(),
    };
    app.wait("the problem", |computer| computer.link == stays);
    app.send(ComputerCommand::Check { again: true });
    assert_eq!(rename_to(&app, "Desk").link, stays);
    assert!(!app.folder.path().join("started").exists());

    fs::remove_dir(&replacement).expect("remove");
    fs::write(&replacement, prepared).expect("write");
    app.send(ComputerCommand::Check { again: true });
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
    let mut started = app.ids(2);
    started.sort();
    assert_eq!(
        started,
        [link("tok-twin", &first), link("tok-work", RESTORED)]
    );

    let folder = app.quit();
    fs::remove_file(&file).expect("delete");
    let app = App::launch(folder, work_and_twin());
    let mut started = app.ids(4).split_off(2);
    started.sort();
    assert_eq!(
        started,
        [link("tok-twin", &first), link("tok-work", &first)]
    );
}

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
    let ids = ComputerIds::open(&paths_in(folder.path())).expect("an ID");
    ids.first().to_owned()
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
    app.ids(2);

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

/// Gives the connection `work` a later ID, applies `edits` to `config.json` while the app can't save
/// the IDs, and quits. Returns the folder, where nothing is in the way of the file anymore.
fn quit_with_unsaved_ids(edits: &[Value]) -> (TempDir, Arc<MemorySecretStore>) {
    let folder = TempDir::new().expect("temp dir");
    let file = ids_file(folder.path());
    fs::create_dir_all(file.parent().expect("folder")).expect("data dir");
    fs::write(&file, json!({ "work": PENDING }).to_string()).expect("write");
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
    app.ids(2);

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
        let (mut folder, store) = quit_with_unsaved_ids(std::slice::from_ref(&connections));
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

/// Catches two connections with one ID, when the sign-in of one still has the first of two edits.
#[test]
fn a_start_finishes_only_the_last_of_two_renames() {
    let edit = |name: &str| {
        json!([
            connection(name, ORIGIN, true),
            // This connection takes the name that the first edit frees.
            connection("work", OTHER_ORIGIN, true)
        ])
    };
    let (folder, store) = quit_with_unsaved_ids(&[edit("office"), edit("desk")]);
    let file = ids_file(folder.path());
    let old = first_id_in(&folder);
    fs::write(&file, json!({ "work": PENDING }).to_string()).expect("write");
    let mut connections = edit("desk");
    // The sign-in with the first edit is the first one that the app reads.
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

/// Catches an app that takes another ID when it can't read its own, which adds a removed computer
/// again, and one that doesn't recover once the file is back.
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
        assert_eq!(back.id, id, "{name}");
    }
}

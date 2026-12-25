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

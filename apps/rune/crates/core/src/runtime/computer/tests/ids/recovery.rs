use super::*;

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
/// start replaces, when the app can't make the replacement the first ID. Also catches a failed try
/// that loses the first ID, which the connection `twin` still has after a member restores the file.
#[test]
fn a_replacement_that_cannot_take_its_place_starts_no_link() {
    #[derive(Debug, PartialEq)]
    enum Problem {
        /// The app can write no file in the folder.
        ReadOnly,
        /// The app can't replace what is at the place of the new ID.
        Blocked,
        /// As `Blocked`, and the member restores the damaged file.
        BlockedThenRestored,
    }
    for problem in [
        Problem::ReadOnly,
        Problem::Blocked,
        Problem::BlockedThenRestored,
    ] {
        let (folder, old) = damage_a_second_id();
        let file = ids_file(folder.path());
        let first = file.with_file_name("computer-id");
        let replacement = replacement_file(folder.path());
        let mut app = App::launch(folder, work_and_twin());
        let no_id = LinkState::NoId { file: file.clone() };
        app.wait("the problem", |computer| computer.link == no_id);
        fs::remove_file(&file).expect("delete");
        let data_dir = file.parent().expect("folder");
        let set_mode = |mode| {
            fs::set_permissions(data_dir, fs::Permissions::from_mode(mode)).expect("set mode");
        };
        let read_only = problem == Problem::ReadOnly;
        let unusable = if read_only {
            set_mode(0o500);
            // The user of the test, such as root, can write the file anyway.
            if fs::write(data_dir.join("probe"), "").is_ok() {
                continue;
            }
            first.clone()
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
        assert_eq!(fs::read_to_string(&first).expect("the first ID"), old[0]);

        if read_only {
            set_mode(0o700);
        } else {
            fs::remove_dir(&replacement).expect("remove");
        }
        if problem == Problem::BlockedThenRestored {
            let folder = app.quit();
            fs::write(&file, json!({ "work": old[1] }).to_string()).expect("write");
            app = App::launch(folder, work_and_twin());
            let mut started = app.ids(2);
            started.sort();
            let link = |token: &str, id: &str| (token.to_owned(), id.to_owned());
            assert_eq!(
                started,
                [link("tok-twin", &old[0]), link("tok-work", &old[1])]
            );
            continue;
        }
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        assert!(!old.contains(&back.id), "{problem:?}");
        assert!(app.ids(2).iter().all(|(_, id)| *id == back.id));
    }
}

/// Catches a new ID that replaces a file with the first ID which the app can't use, once the member
/// deletes the other damaged file. They could still repair or restore it.
#[test]
fn an_unusable_first_id_stays_when_the_damaged_file_is_deleted() {
    for unreadable in [false, true] {
        let folder = TempDir::new().expect("temp dir");
        let id = first_id_in(&folder);
        let file = ids_file(folder.path());
        let first = file.with_file_name("computer-id");
        let set_mode = |mode| {
            fs::set_permissions(&first, fs::Permissions::from_mode(mode)).expect("set mode");
        };
        let text = if unreadable { id.as_str() } else { "damaged" };
        fs::write(&first, text).expect("write");
        fs::write(&file, "damaged").expect("write");
        if unreadable {
            set_mode(0o000);
            // The user of the test, such as root, can read the file anyway.
            if fs::read(&first).is_ok() {
                continue;
            }
        }
        let app = App::launch(folder, work_and_twin());
        let no_id = |file: &Path| LinkState::NoId {
            file: file.to_owned(),
        };
        app.wait("the problem", |computer| computer.link == no_id(&file));
        let replacement = replacement_file(app.folder.path());
        let prepared = fs::read_to_string(&replacement).expect("the replacement");

        fs::remove_file(&file).expect("delete");
        app.send(ComputerCommand::Check { again: true });
        assert_eq!(rename_to(&app, "Desk").link, no_id(&first));
        assert!(!app.folder.path().join("started").exists());
        let kept = fs::read_to_string(&replacement).expect("the replacement");
        assert_eq!(kept, prepared);
        if unreadable {
            set_mode(0o600);
        }
        assert_eq!(fs::read_to_string(&first).expect("the first ID"), text);

        if !unreadable {
            fs::remove_file(&first).expect("delete");
        }
        app.send(ComputerCommand::Check { again: true });
        let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
        assert_eq!(back.id, prepared, "unreadable: {unreadable}");
        assert!(app.ids(2).iter().all(|(_, id)| *id == prepared));
    }
}

/// Catches a new ID, which strands the conversations of this computer, although the app never found a
/// file with later IDs, only a path that it can't follow.
#[test]
fn a_path_without_a_file_does_not_replace_the_first_id() {
    let folder = TempDir::new().expect("temp dir");
    let first = first_id_in(&folder);
    let file = ids_file(folder.path());
    std::os::unix::fs::symlink(&file, &file).expect("a link to itself");
    let app = App::launch(folder, work_and_twin());
    let no_id = LinkState::NoId { file: file.clone() };
    app.wait("the problem", |computer| computer.link == no_id);

    fs::remove_file(&file).expect("delete");
    app.send(ComputerCommand::Check { again: true });
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert!(app.ids(2).iter().all(|(_, id)| *id == first));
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

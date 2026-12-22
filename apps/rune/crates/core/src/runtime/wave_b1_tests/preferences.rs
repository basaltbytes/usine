use super::*;

#[tokio::test]
async fn sidebar_folds_come_back_after_a_restart_and_unfolded_ones_do_not() {
    let tmp = TempDir::new().expect("temp dir");
    let start = || {
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions::default(),
            sink.clone(),
            Arc::new(MemorySecretStore::persistent()),
        );
        cfg.paths_override = Some(temp_paths(&tmp));
        cfg.headless = true;
        (start_runtime_with_config(cfg), sink)
    };
    let folded = |event: &BackendEvent| match event {
        BackendEvent::PreferencesLoaded { folded_sidebar, .. } => {
            Some(folded_sidebar.iter().cloned().collect::<Vec<_>>())
        }
        _ => None,
    };

    let (handle, sink) = start();
    assert!(sink.wait_for(0, folded).await.is_empty());
    for (key, folded) in [("agents", true), ("project:core", true), ("agents", false)] {
        handle.send(AppCommand::SetSidebarFolded {
            key: key.to_owned(),
            folded,
        });
    }
    handle.shutdown_and_wait();

    let (handle, sink) = start();
    assert_eq!(sink.wait_for(0, folded).await, ["project:core"]);
    handle.shutdown_and_wait();
}

/// Catches a saved preference that writes the key bindings of the launch over an edit made since,
/// or that replaces a file whose edit left it invalid.
#[tokio::test]
async fn key_bindings_edited_while_the_app_runs_survive_a_saved_preference() {
    let tmp = TempDir::new().expect("temp dir");
    let file = temp_paths(&tmp).config_file;
    let edit = |text: &str| {
        std::fs::create_dir_all(file.parent().expect("config dir")).expect("create config dir");
        std::fs::write(&file, text).expect("edit config");
    };
    edit(r#"{ "keymap": { "mod+j": "view.refresh" } }"#);

    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions::default(),
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
    );
    cfg.paths_override = Some(temp_paths(&tmp));
    cfg.headless = true;
    let handle = start_runtime_with_config(cfg);
    let bound_to = |command: &'static str| {
        move |event: &BackendEvent| match event {
            BackendEvent::KeymapLoaded(Ok(keymap)) => (keymap["mod+j"] == command).then_some(()),
            _ => None,
        }
    };
    let fold = |key: &str| AppCommand::SetSidebarFolded {
        key: key.to_owned(),
        folded: true,
    };
    sink.wait_for(0, bound_to("view.refresh")).await;

    edit(r#"{ "keymap": { "mod+j": "palette.open" } }"#);
    handle.send(fold("agents"));
    handle.send(AppCommand::ReloadKeymap);
    sink.wait_for(0, bound_to("palette.open")).await;
    let saved = std::fs::read_to_string(&file).expect("read config");
    assert!(saved.contains("agents"), "{saved}");

    let invalid = r#"{ "keymap": { "mod+j": "palette.open", } }"#;
    edit(invalid);
    handle.send(fold("workers"));
    handle.send(AppCommand::ReloadKeymap);
    let refused = |event: &BackendEvent| match event {
        BackendEvent::KeymapLoaded(Err(_)) => Some(()),
        _ => None,
    };
    sink.wait_for(0, refused).await;
    assert_eq!(
        std::fs::read_to_string(&file).expect("read config"),
        invalid
    );
    handle.shutdown_and_wait();
}

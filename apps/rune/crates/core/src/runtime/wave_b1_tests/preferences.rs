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

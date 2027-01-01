use std::cell::Cell;
use std::fs;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::*;

#[test]
fn parse_cli_args_handles_flags_and_positional_path() {
    let tmp = TempDir::new().expect("temp dir");
    let opts = LaunchOptions::parse_args_from_cwd(
        [
            "--port",
            "18444",
            "--server-entry=apps/server/dist/main.js",
            "--smoke-test",
            "--color-theme",
            "catppuccin-latte",
            "my-instance",
        ],
        tmp.path(),
    )
    .expect("parse args");

    assert_eq!(opts.preferred_port, 18444);
    assert_eq!(opts.theme.as_deref(), Some("catppuccin-latte"));
    assert!(opts.smoke_test);
    assert_eq!(
        opts.instance_dir,
        Some(normalize_path(Path::new("my-instance"), tmp.path()))
    );
    assert_eq!(
        opts.server_entry,
        Some(normalize_path(
            Path::new("apps/server/dist/main.js"),
            tmp.path()
        ))
    );
}

/// Catches a second `--plugin-dir` that replaces the first, and a folder that depends on where the
/// app starts later.
#[test]
fn parse_cli_args_reads_the_plugin_options() {
    let tmp = TempDir::new().expect("temp dir");
    let root = fs::canonicalize(tmp.path()).expect("canonical temp dir");
    let absolute = root.join("ci");
    let args = [
        "--no-plugins".to_owned(),
        "--plugin-dir".to_owned(),
        "builds".to_owned(),
        format!("--plugin-dir={}", absolute.display()),
    ];
    let opts = LaunchOptions::parse_args_from_cwd(args, &root).expect("options");
    assert!(opts.no_plugins);
    assert_eq!(opts.plugin_dirs, [root.join("builds"), absolute]);
}

#[test]
fn parse_cli_args_rejects_unknown_flag_and_extra_positional() {
    let tmp = TempDir::new().expect("temp dir");
    assert!(LaunchOptions::parse_args_from_cwd(["--bogus"], tmp.path()).is_err());
    assert!(LaunchOptions::parse_args_from_cwd(["a", "b"], tmp.path()).is_err());
    assert!(LaunchOptions::parse_args_from_cwd(["--port", "abc"], tmp.path()).is_err());
    assert!(
        LaunchOptions::parse_args_from_cwd(
            ["--origin", "https://usine.example.com", "my-instance"],
            tmp.path()
        )
        .is_err()
    );
    assert!(
        LaunchOptions::parse_args_from_cwd(
            [
                "--origin=https://usine.example.com",
                "--server-entry",
                "apps/server/dist/main.js"
            ],
            tmp.path()
        )
        .is_err()
    );
}

#[test]
fn parse_cli_args_supports_remote_origin_and_token_file() {
    let tmp = TempDir::new().expect("temp dir");
    let token_path = tmp.path().join("token.txt");
    fs::write(&token_path, "  usine_secret_token_123 \n").expect("write token");

    let opts = LaunchOptions::parse_args_from_cwd(
        [
            "--origin",
            "https://usine.example.com/",
            "--token-file=token.txt",
        ],
        tmp.path(),
    )
    .expect("parse remote args");

    assert_eq!(opts.origin.as_deref(), Some("https://usine.example.com"));
    assert_eq!(
        opts.token_file,
        Some(normalize_path(Path::new("token.txt"), tmp.path()))
    );
    assert_eq!(
        opts.resolve_remote_token().expect("read token").as_deref(),
        Some("usine_secret_token_123")
    );
    assert_eq!(
        display_origin_host("https://usine.example.com:8443/"),
        "usine.example.com:8443"
    );
}

#[test]
fn persisted_config_saves_atomically_and_caps_recents() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("nested/config.json");
    let mut cfg = PersistedConfig::default();

    for i in 0..12 {
        cfg.record_instance(PathBuf::from(format!("/tmp/inst-{i}")));
    }
    // Re-record an existing item to verify move-to-front deduplication.
    cfg.record_instance(PathBuf::from("/tmp/inst-7"));
    cfg.save(&path).expect("save config");

    let loaded = PersistedConfig::load(&path).expect("load config");
    assert_eq!(loaded.instance_dir, Some(PathBuf::from("/tmp/inst-7")));
    assert_eq!(loaded.recent_instances.len(), MAX_RECENT_INSTANCES);
    assert_eq!(loaded.recent_instances[0], PathBuf::from("/tmp/inst-7"));
    assert_eq!(loaded.recent_instances[1], PathBuf::from("/tmp/inst-11"));
}

#[test]
fn persisted_config_tracks_and_caps_folded_lanes() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let mut cfg = PersistedConfig::default();

    for i in 0..215 {
        cfg.set_lane_folded(format!("proj/lane-{i:03}"), i % 2 == 0);
    }
    assert_eq!(cfg.folded_lanes.len(), MAX_FOLDED_LANES);
    assert_eq!(cfg.folded_lanes.get("proj/lane-214"), Some(&true));

    // Inserting a lexicographically smallest key must not evict itself.
    cfg.set_lane_folded("000/pinned".to_owned(), false);
    assert_eq!(cfg.folded_lanes.len(), MAX_FOLDED_LANES);
    assert_eq!(cfg.folded_lanes.get("000/pinned"), Some(&false));

    cfg.save(&path).expect("save config");
    let loaded = PersistedConfig::load(&path).expect("load config");
    assert_eq!(loaded.folded_lanes.len(), MAX_FOLDED_LANES);
    assert_eq!(loaded.folded_lanes.get("000/pinned"), Some(&false));
}

#[test]
fn desktop_paths_includes_updates_dir_under_cache() {
    let tmp = TempDir::new().expect("temp dir");
    let cache = tmp.path().join("cache");
    let paths = DesktopPaths::from_roots(
        tmp.path().join("config"),
        cache.clone(),
        tmp.path().join("data"),
        tmp.path().join("instance"),
    );
    assert_eq!(paths.updates_dir, cache.join("updates"));
}

#[test]
fn persisted_config_round_trips_with_and_without_update_channel() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");

    // 1. Default config omits `update_channel` and falls back to build default.
    let default_cfg = PersistedConfig::default();
    assert_eq!(default_cfg.update_channel, None);
    assert_eq!(
        default_cfg.resolved_update_channel(),
        default_update_channel()
    );
    default_cfg.save(&path).expect("save default config");
    let raw_default = fs::read_to_string(&path).expect("read default config");
    assert!(!raw_default.contains("update_channel"));
    let loaded_default = PersistedConfig::load(&path).expect("load default config");
    assert_eq!(loaded_default.update_channel, None);
    assert_eq!(
        loaded_default.resolved_update_channel(),
        default_update_channel()
    );

    // 2. Explicit Next channel persists as `"next"` and resolves to Next.
    let mut next_cfg = loaded_default;
    next_cfg.update_channel = Some(UpdateChannel::Next);
    next_cfg.save(&path).expect("save next config");
    let raw_next = fs::read_to_string(&path).expect("read next config");
    assert!(raw_next.contains("\"update_channel\": \"next\""));
    let loaded_next = PersistedConfig::load(&path).expect("load next config");
    assert_eq!(loaded_next.update_channel, Some(UpdateChannel::Next));
    assert_eq!(loaded_next.resolved_update_channel(), UpdateChannel::Next);

    // 3. Explicit Stable channel persists as `"stable"` and resolves to Stable.
    let mut stable_cfg = loaded_next;
    stable_cfg.update_channel = Some(UpdateChannel::Stable);
    stable_cfg.save(&path).expect("save stable config");
    let loaded_stable = PersistedConfig::load(&path).expect("load stable config");
    assert_eq!(loaded_stable.update_channel, Some(UpdateChannel::Stable));
    assert_eq!(
        loaded_stable.resolved_update_channel(),
        UpdateChannel::Stable
    );
}

/// Catches a toast or a log line that shows a secret written in the wrong place of the file.
#[test]
fn a_skipped_value_is_named_and_never_quoted() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let remote = |field: &str, value: Value| {
        let mut entry = serde_json::json!({
            "id": "a", "name": "A", "kind": "remote", "origin": "https://a.example"
        });
        entry[field] = value;
        serde_json::json!({ "connections": [entry] })
    };
    let secret = || Value::from("https://me:s3cret@h.example");
    for (config, name) in [
        (
            serde_json::json!({ "connections": [secret()] }),
            "connections[0] (",
        ),
        (remote("kind", secret()), "connections[0].kind ("),
        (remote("origin", Value::from(5)), "connections[0].origin ("),
        (
            remote("last_used_at", secret()),
            "connections[0].last_used_at (",
        ),
        (remote("computer", secret()), "connections[0].computer ("),
        (
            serde_json::json!({ "harnesses": { "claude": secret() } }),
            "harnesses (",
        ),
        (
            serde_json::json!({ "folded_lanes": { "core/x": secret() } }),
            "folded_lanes[\"core/x\"] (",
        ),
        (
            serde_json::json!({ "folded_lanes": { "core/x": true, "https://me:s3cret@h.example": 1 } }),
            "folded_lanes[1] (",
        ),
        (
            serde_json::json!({ "update_channel": secret() }),
            "update_channel (",
        ),
        (
            serde_json::json!({ "recent_instances": secret() }),
            "recent_instances (",
        ),
    ] {
        fs::write(&path, config.to_string()).expect("write config");
        let loaded = PersistedConfig::load(&path).expect("load config");
        let skipped = loaded.operator.skipped.join(" ");
        assert!(skipped.starts_with(name), "{skipped}");
        assert!(skipped.contains("expected"), "{skipped}");
        assert!(!skipped.contains("s3cret"), "{skipped}");
    }

    fs::write(&path, secret().to_string()).expect("write config");
    let error = PersistedConfig::load(&path).expect_err("not an object");
    assert!(!error.to_string().contains("s3cret"), "{error}");
}

/// Catches a save that writes over an edit that another program saved during it.
#[test]
fn a_save_starts_over_when_the_file_changes_during_it() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    fs::write(&path, "{}").expect("write config");
    let mut file = ConfigFile::open(path.clone());

    let edit = r#"{ "keymap": { "mod+j": "palette.open" } }"#;
    let edited = Cell::new(false);
    file.save(|config| {
        if !edited.replace(true) {
            fs::write(&path, edit).expect("edit config");
        }
        config.set_sidebar_folded("agents".to_owned(), true);
    })
    .expect("save");
    let saved = fs::read_to_string(&path).expect("read config");
    assert!(saved.contains("palette.open"), "{saved}");
    assert!(saved.contains("agents"), "{saved}");

    // A program that never stops writing makes the save fail.
    let edits = Cell::new(0);
    let result = file.save(|config| {
        edits.set(edits.get() + 1);
        fs::write(&path, format!(r#"{{ "keymap": {} }}"#, edits.get())).expect("edit config");
        config.set_sidebar_folded("workers".to_owned(), true);
    });
    assert!(result.is_err());
    assert!(file.failure().is_some());
    let saved = fs::read_to_string(&path).expect("read config");
    assert_eq!(saved, format!(r#"{{ "keymap": {} }}"#, edits.get()));
}

/// Catches a fold that comes back after the operator undid it, because it was made while the file
/// was invalid.
#[test]
fn a_waiting_change_that_is_undone_stays_undone() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let valid = PersistedConfig::default();
    valid.save(&path).expect("write config");
    let text = fs::read_to_string(&path).expect("read config");
    let mut file = ConfigFile::open(path.clone());

    fs::write(&path, format!("{text},")).expect("break config");
    file.keep(|config| config.set_sidebar_folded("agents".to_owned(), true));
    fs::write(&path, &text).expect("correct config");
    file.keep(|config| config.set_sidebar_folded("agents".to_owned(), false));
    file.keep(|config| config.set_sidebar_folded("workers".to_owned(), true));
    let saved = fs::read_to_string(&path).expect("read config");
    assert!(saved.contains("workers"), "{saved}");
    assert!(!saved.contains("agents"), "{saved}");
}

/// Catches a save that replaces the file while an editor, which emptied it first, still writes it.
#[test]
fn a_file_that_was_just_emptied_is_left_to_its_editor() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    fs::write(&path, r#"{ "keymap": { "mod+j": "view.refresh" } }"#).expect("write config");
    let mut file = ConfigFile::open(path.clone());
    let fold = |config: &mut PersistedConfig| config.set_sidebar_folded("agents".to_owned(), true);

    fs::write(&path, "").expect("empty config");
    file.keep(fold);
    assert!(file.failure().is_some());
    assert_eq!(fs::read_to_string(&path).expect("read config"), "");

    fs::write(&path, r#"{ "keymap": { "mod+j": "palette.open" } }"#).expect("write config");
    file.reload();
    assert_eq!(file.failure(), None);
    let saved = fs::read_to_string(&path).expect("read config");
    assert!(saved.contains("palette.open"), "{saved}");
    assert!(saved.contains("agents"), "{saved}");

    // A file that stays empty is written again by the save after that.
    fs::write(&path, "").expect("empty config");
    assert!(file.save(fold).is_err());
    file.save(fold).expect("save");
    let saved = fs::read_to_string(&path).expect("read config");
    assert!(saved.contains("agents"), "{saved}");
}

/// Catches a Reload that erases the key bindings and the layout, when the alert asks for it because
/// another program emptied the file.
#[test]
fn reload_writes_an_emptied_file_again_with_the_operators_settings() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let own = serde_json::json!({
        "keymap": { "mod+j": "view.refresh" }, "layout": { "status_bar": ["running"] }
    });
    let refused: [fn(&mut ConfigFile); 2] = [
        |file| file.keep(|config| config.set_sidebar_folded("agents".to_owned(), true)),
        |file| assert!(file.save(|config| config.connections.clear()).is_err()),
    ];
    for refused in refused {
        fs::write(&path, own.to_string()).expect("write config");
        let mut file = ConfigFile::open(path.clone());
        fs::write(&path, "").expect("empty config");
        refused(&mut file);
        assert!(file.failure().is_some());

        file.reload();
        assert_eq!(file.failure(), None);
        let saved = saved_config(&path);
        assert_eq!(saved["keymap"], own["keymap"]);
        assert_eq!(saved["layout"], own["layout"]);
        assert_eq!(file.values().operator.keymap, own["keymap"]);
    }
}

/// Catches a wrong value that turns off a part of the presence, that a save erases, or that goes
/// unreported.
#[test]
fn a_wrong_preference_is_named_stays_in_the_file_and_counts_as_absent() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let config =
        serde_json::json!({ "app_badge": "no", "menu_bar": "no", "theme": { "id": "latte" } });
    fs::write(&path, config.to_string()).expect("write config");

    let mut file = ConfigFile::open(path.clone());
    let presence = file.values().presence();
    assert!(presence.app_badge && presence.menu_bar);
    let skipped = file.values().operator.skipped.join(" ");
    for key in ["app_badge", "menu_bar", "theme (expected a string)"] {
        assert!(skipped.contains(key), "{skipped}");
    }
    file.keep(|config| config.set_sidebar_folded("agents".to_owned(), true));
    let saved = saved_config(&path);
    for key in ["app_badge", "menu_bar", "theme"] {
        assert_eq!(saved[key], config[key], "{key}");
    }
}

fn saved_config(path: &Path) -> Value {
    let text = fs::read_to_string(path).expect("read config");
    serde_json::from_str(&text).expect("valid config")
}

fn remote_entry(id: &str) -> Value {
    serde_json::json!({
        "id": id, "name": id, "kind": "remote", "origin": format!("https://{id}.example")
    })
}

/// Catches a save that erases what the operator noted in a connection, or that moves a wrong entry,
/// so that the message about it names another one.
#[test]
fn a_save_changes_only_its_own_keys_of_a_connection() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let mut entries = ["a", "b", "c"].map(remote_entry);
    entries[0]["origin"] = Value::from(5);
    entries[1]["note"] = Value::from("mine");
    let config = serde_json::json!({ "connections": entries, "active_connection_id": "b" });
    fs::write(&path, config.to_string()).expect("write config");

    let mut file = ConfigFile::open(path.clone());
    let fold = |config: &mut PersistedConfig| config.set_sidebar_folded("agents".to_owned(), true);
    file.save(fold).expect("save a fold");
    assert_eq!(saved_config(&path)["connections"], config["connections"]);
    let skipped = file.values().operator.skipped.join(" ");
    assert!(skipped.contains("connections[0].origin"), "{skipped}");

    file.save(|config| config.rename_connection("b", "Renamed".to_owned()))
        .expect("rename");
    file.remove_connection("c").expect("remove");
    entries[1]["name"] = Value::from("Renamed");
    let saved = saved_config(&path);
    assert_eq!(saved["connections"], serde_json::json!(entries[..2]));
}

/// Catches a save that erases what the operator wrote next to the app's own settings of a computer,
/// or that keeps an empty entry for an agent without a path.
#[test]
fn a_save_changes_only_its_own_settings_of_a_computer() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let mut entry = remote_entry("a");
    entry["computer"] = serde_json::json!({ "enabled": true, "name": "Studio", "note": "mine" });
    let config = serde_json::json!({
        "connections": [entry],
        "active_connection_id": "a",
        "harnesses": { "codex": { "path": "/opt/codex" }, "claude": { "path": "/opt/claude" } },
    });
    fs::write(&path, config.to_string()).expect("write config");

    let mut file = ConfigFile::open(path.clone());
    file.save(|config| {
        config.change_computer("a", |settings| settings.enabled = false);
        config.set_harness_path("codex", None);
    })
    .expect("save");
    let saved = saved_config(&path);
    let expected = serde_json::json!({ "enabled": false, "name": "Studio", "note": "mine" });
    assert_eq!(saved["connections"][0]["computer"], expected);
    let expected = serde_json::json!({ "claude": { "path": "/opt/claude" } });
    assert_eq!(saved["harnesses"], expected);
}

/// Catches an effort that no instance accepts and that the app can't start with, or that it changes
/// into another one that the member didn't choose.
#[test]
fn an_effort_that_no_instance_accepts_is_none() {
    let read = |effort: Value| {
        let settings = serde_json::json!({ "agent": "codex", "effort": effort });
        let settings = serde_json::from_value::<ComputerSettings>(settings).expect("settings");
        settings.effort.map(|effort| effort.as_str().to_owned())
    };
    assert_eq!(read("persistent".into()).as_deref(), Some("persistent"));
    for refused in [serde_json::json!(3), "  ".into(), Value::Null] {
        assert_eq!(read(refused), None);
    }
}

/// Catches a choice that is lost at the next launch, because the app already had that connection
/// open in place of one that it can't read.
#[test]
fn choosing_the_connection_that_is_open_is_saved() {
    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    let mut entries = ["a", "b"].map(remote_entry);
    entries[0]["origin"] = Value::from(5);
    let config = serde_json::json!({ "connections": entries, "active_connection_id": "a" });
    fs::write(&path, config.to_string()).expect("write config");

    let mut file = ConfigFile::open(path.clone());
    assert_eq!(file.values().active_connection_id.as_deref(), Some("b"));
    file.keep(|config| config.set_sidebar_folded("agents".to_owned(), true));
    assert_eq!(saved_config(&path)["active_connection_id"], "a");
    file.keep(|config| config.set_active_connection("b"));
    assert_eq!(saved_config(&path)["active_connection_id"], "b");
}

/// Catches a switch in **Desktop plugins** that loses what another version of the app or the user
/// wrote about a plugin.
#[test]
fn a_switch_keeps_the_rest_of_a_plugins_entry() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config.json");
    let written = serde_json::json!({ "plugins": {
        "builds": { "settings": { "token": "a" } },
        "notes": "off",
        "ci": { "enabled": "no" },
    } });
    fs::write(&path, written.to_string()).expect("write config");
    let mut file = ConfigFile::open(path.clone());
    let skipped = [
        "plugins[\"notes\"] (expected an object)",
        "plugins[\"ci\"].enabled (expected `true` or `false`)",
    ];
    assert_eq!(file.values().operator.skipped, skipped);
    assert!(file.values().disabled_plugins().is_empty());

    let unrelated = |config: &mut PersistedConfig| config.set_sidebar_folded("a".into(), true);
    file.save(unrelated).expect("save");
    assert_eq!(saved_config(&path)["plugins"], written["plugins"]);

    file.save(|config| config.set_plugin_enabled("builds".into(), false))
        .expect("save");
    let mut expected = written["plugins"].clone();
    expected["builds"]["enabled"] = serde_json::json!(false);
    assert_eq!(saved_config(&path)["plugins"], expected);
    let again = ConfigFile::open(path);
    let off = again.values().disabled_plugins();
    assert_eq!(off, ["builds".to_owned()].into());
}

/// Catches a feature that is on although nobody turned it on, an unknown name that the app reports
/// or erases, and a wrong value that goes unreported.
#[test]
fn an_experimental_feature_is_on_only_when_the_file_says_so() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config.json");
    let read = |text: &str| {
        fs::write(&path, text).expect("write config");
        let file = ConfigFile::open(path.clone());
        let skipped = file.values().operator.skipped.clone();
        (file.values().experimental.is_on(TABS), skipped)
    };
    assert_eq!(read("{}"), (false, vec![]));
    let off = r#"{ "experimental": { "tabs": false } }"#;
    assert_eq!(read(off), (false, vec![]));
    let wrong = vec!["experimental.tabs (expected `true` or `false`)".to_owned()];
    let text = r#"{ "experimental": { "tabs": "on" } }"#;
    assert_eq!(read(text), (false, wrong));
    let wrong = vec!["experimental (expected an object)".to_owned()];
    assert_eq!(read(r#"{ "experimental": true }"#), (false, wrong));
    let later = r#"{ "experimental": { "tabs": true, "later": { "a": 1 } } }"#;
    assert_eq!(read(later), (true, vec![]));

    let mut file = ConfigFile::open(path.clone());
    file.save(|config| config.experimental.set(TABS, false))
        .expect("save");
    let expected = serde_json::json!({ "tabs": false, "later": { "a": 1 } });
    assert_eq!(saved_config(&path)["experimental"], expected);
}

/// Catches an alert that goes away while the file still can't be written.
#[cfg(unix)]
#[test]
fn a_refused_action_does_not_clear_the_alert_about_a_failed_write() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new().expect("temp dir");
    let path = tmp.path().join("config.json");
    fs::write(&path, "{}").expect("write config");
    let mut file = ConfigFile::open(path.clone());
    let set_mode = |mode| {
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(mode)).expect("set mode");
    };
    set_mode(0o500);
    // The user of the test, such as root, can write the file anyway.
    let enforced = fs::write(tmp.path().join("probe"), "").is_err();
    if enforced {
        let fold = |config: &mut PersistedConfig| config.set_sidebar_folded("x".to_owned(), true);
        assert!(file.save(fold).is_err());
        fs::write(&path, r#"{ "connections": {} }"#).expect("edit config");
        let add = |config: &mut PersistedConfig| {
            config.upsert_remote_connection("https://a.example".to_owned(), None)
        };
        let error = file.save(add).expect_err("no list");
        assert_eq!(error, SaveError::ConnectionsNotAList);
        assert!(file.failure().is_some());
    }
    set_mode(0o700);
    if enforced {
        file.reload();
        assert_eq!(file.failure(), None);
    }
}

fn make_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(path).expect("meta").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).expect("chmod");
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

#[test]
fn discover_server_entry_respects_precedence() {
    let tmp = TempDir::new().expect("temp dir");
    let monorepo_entry = tmp.path().join("apps/server/dist/main.js");
    let nm_entry = tmp.path().join("node_modules/@usine/server/dist/main.js");
    let explicit_entry = tmp.path().join("custom/main.js");

    for file in [&monorepo_entry, &nm_entry, &explicit_entry] {
        fs::create_dir_all(file.parent().expect("parent")).expect("mkdir");
        fs::write(file, "// server").expect("write");
    }

    let deep = tmp.path().join("apps/rune/target/debug");
    fs::create_dir_all(&deep).expect("mkdir deep");

    // 1. Explicit override wins over env and walk.
    let found = discover_server_entry_in(
        Some(&explicit_entry),
        Some(&nm_entry),
        None,
        None,
        std::slice::from_ref(&deep),
        None,
        ServerCompatibility::current(false),
    )
    .expect("explicit");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&explicit_entry).expect("canon"))
    );

    // 2. Env override wins over walk.
    let found = discover_server_entry_in(
        None,
        Some(&nm_entry),
        None,
        None,
        std::slice::from_ref(&deep),
        None,
        ServerCompatibility::current(false),
    )
    .expect("env");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&nm_entry).expect("canon"))
    );

    // 3. Monorepo walk beats node_modules walk.
    let found = discover_server_entry_in(
        None,
        None,
        None,
        None,
        std::slice::from_ref(&deep),
        None,
        ServerCompatibility::current(false),
    )
    .expect("monorepo");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&monorepo_entry).expect("canon"))
    );

    // 4. Falls back to node_modules if monorepo file is absent.
    fs::remove_file(&monorepo_entry).expect("rm");
    let found = discover_server_entry_in(
        None,
        None,
        None,
        None,
        std::slice::from_ref(&deep),
        None,
        ServerCompatibility::current(false),
    )
    .expect("node_modules");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&nm_entry).expect("canon"))
    );
}

#[test]
fn discover_server_entry_prioritizes_bundled_macos_and_sibling_resources() {
    let tmp = TempDir::new().expect("temp dir");

    let monorepo_entry = tmp.path().join("apps/server/dist/main.js");
    let mac_exe = tmp.path().join("Usine.app/Contents/MacOS/usine-rune");
    let mac_bundled = tmp
        .path()
        .join("Usine.app/Contents/Resources/server/dist/main.js");
    let mac_bundled_nm = tmp
        .path()
        .join("Usine.app/Contents/Resources/server/node_modules/@usine/server/dist/main.js");
    let sibling_exe = tmp.path().join("pkg/usine-rune");
    let sibling_bundled = tmp.path().join("pkg/resources/server/dist/main.js");

    for file in [
        &monorepo_entry,
        &mac_bundled,
        &mac_bundled_nm,
        &sibling_bundled,
    ] {
        fs::create_dir_all(file.parent().expect("parent")).expect("mkdir");
        fs::write(file, "// server").expect("write");
    }
    fs::create_dir_all(mac_exe.parent().expect("mac parent")).expect("mkdir macos");
    fs::create_dir_all(sibling_exe.parent().expect("pkg parent")).expect("mkdir pkg");

    assert_eq!(
        bundled_resources_dir(&mac_exe),
        Some(tmp.path().join("Usine.app/Contents/Resources"))
    );
    assert_eq!(
        bundled_resources_dir(&sibling_exe),
        Some(tmp.path().join("pkg/resources"))
    );

    let roots = vec![tmp.path().to_path_buf()];

    // 1. macOS Contents/Resources/server/dist/main.js beats workspace ancestors.
    let found = discover_server_entry_in(
        None,
        None,
        None,
        Some(&mac_exe),
        &roots,
        None,
        ServerCompatibility::current(false),
    )
    .expect("mac bundled");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled).expect("canon"))
    );

    // 2. Falls back to Contents/Resources/server/node_modules/@usine/server/dist/main.js.
    fs::remove_file(&mac_bundled).expect("rm mac bundled");
    let found = discover_server_entry_in(
        None,
        None,
        None,
        Some(&mac_exe),
        &roots,
        None,
        ServerCompatibility::current(false),
    )
    .expect("mac bundled nm");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled_nm).expect("canon"))
    );

    // 3. Sibling resources/server/dist/main.js beats workspace ancestors on Linux/Windows layout.
    let found = discover_server_entry_in(
        None,
        None,
        None,
        Some(&sibling_exe),
        &roots,
        None,
        ServerCompatibility::current(false),
    )
    .expect("sibling bundled");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&sibling_bundled).expect("canon"))
    );
}

#[test]
fn discover_server_entry_finds_external_usine_cli_on_path() {
    let tmp = TempDir::new().expect("temp dir");
    let isolated_root = tmp.path().join("empty-workspace");
    fs::create_dir_all(&isolated_root).expect("mkdir workspace");

    // 1. Standalone executable / wrapper script on PATH -> ServerEntry::Executable.
    let wrapper_dir = tmp.path().join("wrapper-bin");
    fs::create_dir_all(&wrapper_dir).expect("mkdir wrapper bin");
    let cli_name = if cfg!(windows) { "usine.cmd" } else { "usine" };
    let wrapper = wrapper_dir.join(cli_name);
    fs::write(&wrapper, "#!/bin/sh\nexec echo usine\n").expect("write wrapper");
    make_executable(&wrapper);

    let found = discover_server_entry_in(
        None,
        None,
        None,
        None,
        std::slice::from_ref(&isolated_root),
        Some(wrapper_dir.to_string_lossy().as_ref()),
        ServerCompatibility::current(false),
    )
    .expect("wrapper on PATH");
    assert_eq!(found, ServerEntry::Executable(wrapper.clone()));

    // 2. Symlink to a `.js` / `.mjs` target on PATH -> ServerEntry::NodeScript(canonical_target).
    #[cfg(unix)]
    {
        let symlink_dir = tmp.path().join("npm-bin");
        fs::create_dir_all(&symlink_dir).expect("mkdir npm bin");
        let js_target = tmp.path().join("lib/@usine/server/dist/main.js");
        fs::create_dir_all(js_target.parent().expect("parent")).expect("mkdir dist");
        fs::write(&js_target, "#!/usr/bin/env node\n").expect("write js target");
        make_executable(&js_target);

        let symlink_path = symlink_dir.join("usine");
        std::os::unix::fs::symlink(&js_target, &symlink_path).expect("symlink js");

        let found = discover_server_entry_in(
            None,
            None,
            None,
            None,
            std::slice::from_ref(&isolated_root),
            Some(symlink_dir.to_string_lossy().as_ref()),
            ServerCompatibility::current(false),
        )
        .expect("symlinked js on PATH");
        assert_eq!(
            found,
            ServerEntry::NodeScript(fs::canonicalize(&js_target).expect("canon js"))
        );

        let mjs_dir = tmp.path().join("pnpm-bin");
        fs::create_dir_all(&mjs_dir).expect("mkdir pnpm bin");
        let mjs_target = tmp.path().join("lib/@usine/server/dist/cli.mjs");
        fs::write(&mjs_target, "#!/usr/bin/env node\n").expect("write mjs target");
        make_executable(&mjs_target);
        std::os::unix::fs::symlink(&mjs_target, mjs_dir.join("usine")).expect("symlink mjs");

        let found = discover_server_entry_in(
            None,
            None,
            None,
            None,
            std::slice::from_ref(&isolated_root),
            Some(mjs_dir.to_string_lossy().as_ref()),
            ServerCompatibility::current(false),
        )
        .expect("symlinked mjs on PATH");
        assert_eq!(
            found,
            ServerEntry::NodeScript(fs::canonicalize(&mjs_target).expect("canon mjs"))
        );
    }

    // 3. Missing server emits actionable install guidance with exact matching version.
    let empty_bin = tmp.path().join("empty-bin");
    fs::create_dir_all(&empty_bin).expect("mkdir empty bin");
    let err = discover_server_entry_in(
        None,
        None,
        None,
        None,
        std::slice::from_ref(&isolated_root),
        Some(empty_bin.to_string_lossy().as_ref()),
        ServerCompatibility::current(false),
    )
    .expect_err("missing server");
    let msg = err.to_string();
    assert!(msg.contains(&format!("npm install -g @usine/server@{CLIENT_VERSION}")));
    assert!(msg.contains("--server-entry"));
    assert!(msg.contains("remote"));
}

fn write_hoisted_instance_server(
    instance_dir: &Path,
    server_version: &str,
    api_version: Option<&str>,
    contract: Option<&str>,
) -> PathBuf {
    let server_dir = instance_dir.join("node_modules/@usine/server");
    let main_js = server_dir.join("dist/main.js");
    fs::create_dir_all(main_js.parent().expect("dist")).expect("mkdir server dist");
    fs::write(&main_js, "// instance server").expect("write main");
    fs::write(
        server_dir.join("package.json"),
        format!(r#"{{"name":"@usine/server","version":"{server_version}"}}"#),
    )
    .expect("write server package.json");

    if let Some(api_ver) = api_version {
        let api_dir = instance_dir.join("node_modules/@usine/api");
        fs::create_dir_all(api_dir.join("dist")).expect("mkdir api dist");
        fs::write(
            api_dir.join("package.json"),
            format!(r#"{{"name":"@usine/api","version":"{api_ver}"}}"#),
        )
        .expect("write api package.json");
        if let Some(hash) = contract {
            fs::write(api_dir.join("dist/contract.txt"), format!("{hash}\n"))
                .expect("write contract.txt");
        }
    }
    main_js
}

fn write_bundled_fixtures(root: &Path) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let mac_exe = root.join("Usine.app/Contents/MacOS/usine-rune");
    let mac_bundled =
        root.join("Usine.app/Contents/Resources/server/node_modules/@usine/server/dist/main.js");
    let sibling_exe = root.join("pkg/usine-rune");
    let sibling_bundled = root.join("pkg/resources/server/node_modules/@usine/server/dist/main.js");
    for file in [&mac_bundled, &sibling_bundled] {
        fs::create_dir_all(file.parent().expect("parent")).expect("mkdir bundled");
        fs::write(file, "// bundled").expect("write bundled");
    }
    fs::create_dir_all(mac_exe.parent().expect("mac parent")).expect("mkdir macos");
    fs::create_dir_all(sibling_exe.parent().expect("pkg parent")).expect("mkdir pkg");
    (mac_exe, mac_bundled, sibling_exe, sibling_bundled)
}

#[test]
fn discover_server_entry_prefers_compatible_instance_local_over_bundled_in_npm_and_pnpm_layouts() {
    let tmp = TempDir::new().expect("temp dir");
    let (mac_exe, mac_bundled, sibling_exe, sibling_bundled) = write_bundled_fixtures(tmp.path());
    let compat = ServerCompatibility {
        client_version: "0.14.0",
        client_contract: Some("0123456789abcdef"),
        supported_api_major: None,
        allow_version_mismatch: false,
    };

    // 1. Zero-setup instance folder (no node_modules/@usine/server) selects bundled server.
    let empty_instance = tmp.path().join("empty-instance");
    fs::create_dir_all(&empty_instance).expect("mkdir empty instance");
    let found = discover_server_entry_in(
        None,
        None,
        Some(&empty_instance),
        Some(&mac_exe),
        &[],
        None,
        compat,
    )
    .expect("zero-setup mac bundled");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled).expect("canon mac bundled"))
    );

    // 2. Compatible npm-hoisted instance-local server beats both macOS and sibling bundled servers.
    let hoisted_instance = tmp.path().join("hoisted-instance");
    let hoisted_main = write_hoisted_instance_server(
        &hoisted_instance,
        "0.14.2",
        Some("0.14.2"),
        Some("0123456789abcdef"),
    );
    let expected_hoisted = ServerEntry::NodeScript(fs::canonicalize(&hoisted_main).expect("canon"));

    let found_mac = discover_server_entry_in(
        None,
        None,
        Some(&hoisted_instance),
        Some(&mac_exe),
        &[],
        None,
        compat,
    )
    .expect("hoisted beats mac bundled");
    assert_eq!(found_mac, expected_hoisted);

    let found_sibling = discover_server_entry_in(
        None,
        None,
        Some(&hoisted_instance),
        Some(&sibling_exe),
        &[],
        None,
        compat,
    )
    .expect("hoisted beats sibling bundled");
    assert_eq!(found_sibling, expected_hoisted);

    // 3. Explicit --server-entry and USINE_SERVER_ENTRY still override compatible instance-local.
    let explicit_entry = tmp.path().join("override/main.js");
    fs::create_dir_all(explicit_entry.parent().expect("parent")).expect("mkdir override");
    fs::write(&explicit_entry, "// override").expect("write override");
    let expected_override =
        ServerEntry::NodeScript(fs::canonicalize(&explicit_entry).expect("canon override"));

    let found_flag = discover_server_entry_in(
        Some(&explicit_entry),
        None,
        Some(&hoisted_instance),
        Some(&mac_exe),
        &[],
        None,
        compat,
    )
    .expect("flag overrides instance-local");
    assert_eq!(found_flag, expected_override);

    let found_env = discover_server_entry_in(
        None,
        Some(&explicit_entry),
        Some(&hoisted_instance),
        Some(&mac_exe),
        &[],
        None,
        compat,
    )
    .expect("env overrides instance-local");
    assert_eq!(found_env, expected_override);

    // 4. Compatible pnpm symlinked virtual-store layout resolves @usine/api beside the canonical
    //    server entry inside `.pnpm/@usine+server@.../node_modules/@usine/api`.
    #[cfg(unix)]
    {
        let pnpm_instance = tmp.path().join("pnpm-instance");
        let pnpm_server_pkg = pnpm_instance
            .join("node_modules/.pnpm/@usine+server@0.14.0/node_modules/@usine/server");
        let pnpm_server_main = pnpm_server_pkg.join("dist/main.js");
        fs::create_dir_all(pnpm_server_main.parent().expect("dist")).expect("mkdir pnpm server");
        fs::write(&pnpm_server_main, "// pnpm server").expect("write pnpm main");
        fs::write(
            pnpm_server_pkg.join("package.json"),
            r#"{"name":"@usine/server","version":"0.14.0"}"#,
        )
        .expect("write pnpm server pkg");

        let pnpm_api_pkg =
            pnpm_instance.join("node_modules/.pnpm/@usine+api@0.14.0/node_modules/@usine/api");
        fs::create_dir_all(pnpm_api_pkg.join("dist")).expect("mkdir pnpm api");
        fs::write(
            pnpm_api_pkg.join("package.json"),
            r#"{"name":"@usine/api","version":"0.14.0"}"#,
        )
        .expect("write pnpm api pkg");
        fs::write(pnpm_api_pkg.join("dist/contract.txt"), "0123456789abcdef\n")
            .expect("write pnpm contract");

        // Symlink `@usine/api` inside `@usine+server`'s virtual store node_modules, and symlink
        // `@usine/server` into the instance's top-level `node_modules/@usine/server` (no top-level
        // `@usine/api`, matching strict pnpm isolation).
        std::os::unix::fs::symlink(
            &pnpm_api_pkg,
            pnpm_server_pkg.parent().expect("scope").join("api"),
        )
        .expect("symlink pnpm api");
        fs::create_dir_all(pnpm_instance.join("node_modules/@usine")).expect("mkdir scope");
        std::os::unix::fs::symlink(
            &pnpm_server_pkg,
            pnpm_instance.join("node_modules/@usine/server"),
        )
        .expect("symlink pnpm server");

        let found_pnpm = discover_server_entry_in(
            None,
            None,
            Some(&pnpm_instance),
            Some(&sibling_exe),
            &[],
            None,
            compat,
        )
        .expect("pnpm instance-local beats bundled");
        assert_eq!(
            found_pnpm,
            ServerEntry::NodeScript(fs::canonicalize(&pnpm_server_main).expect("canon pnpm main"))
        );
    }

    // 5. Ensure sibling bundled is selected for zero-setup too.
    let found_empty_sibling = discover_server_entry_in(
        None,
        None,
        Some(&empty_instance),
        Some(&sibling_exe),
        &[],
        None,
        compat,
    )
    .expect("zero-setup sibling bundled");
    assert_eq!(
        found_empty_sibling,
        ServerEntry::NodeScript(fs::canonicalize(&sibling_bundled).expect("canon sibling bundled"))
    );
}

#[test]
fn discover_server_entry_skips_incompatible_instance_local_unless_mismatch_allowed() {
    let tmp = TempDir::new().expect("temp dir");
    let (mac_exe, mac_bundled, _, _) = write_bundled_fixtures(tmp.path());
    let expected_bundled =
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled).expect("canon bundled"));

    let strict_with_contract = ServerCompatibility {
        client_version: "0.14.0",
        client_contract: Some("0123456789abcdef"),
        supported_api_major: None,
        allow_version_mismatch: false,
    };

    // 1. Mismatched 0.x contract falls back to bundled server.
    let wrong_contract_dir = tmp.path().join("wrong-contract");
    let wrong_contract_main = write_hoisted_instance_server(
        &wrong_contract_dir,
        "0.14.0",
        Some("0.14.0"),
        Some("fedcba9876543210"),
    );
    let found = discover_server_entry_in(
        None,
        None,
        Some(&wrong_contract_dir),
        Some(&mac_exe),
        &[],
        None,
        strict_with_contract,
    )
    .expect("mismatched contract falls back");
    assert_eq!(found, expected_bundled);

    // 2. allow_version_mismatch: true selects instance-local even on contract mismatch.
    let allow_mismatch = ServerCompatibility {
        allow_version_mismatch: true,
        ..strict_with_contract
    };
    let found_allowed = discover_server_entry_in(
        None,
        None,
        Some(&wrong_contract_dir),
        Some(&mac_exe),
        &[],
        None,
        allow_mismatch,
    )
    .expect("allow_version_mismatch selects local");
    assert_eq!(
        found_allowed,
        ServerEntry::NodeScript(fs::canonicalize(&wrong_contract_main).expect("canon local"))
    );

    // 3. Missing contract.txt when client has a contract (half-installed layout) falls back even
    //    when release strings match.
    let missing_contract_dir = tmp.path().join("missing-contract");
    write_hoisted_instance_server(&missing_contract_dir, "0.14.0", Some("0.14.0"), None);
    let found_missing_contract = discover_server_entry_in(
        None,
        None,
        Some(&missing_contract_dir),
        Some(&mac_exe),
        &[],
        None,
        strict_with_contract,
    )
    .expect("missing contract falls back");
    assert_eq!(found_missing_contract, expected_bundled);

    // 4. Missing @usine/api entirely when client has a contract falls back even on same version.
    let missing_api_dir = tmp.path().join("missing-api");
    write_hoisted_instance_server(&missing_api_dir, "0.14.0", None, None);
    let found_missing_api = discover_server_entry_in(
        None,
        None,
        Some(&missing_api_dir),
        Some(&mac_exe),
        &[],
        None,
        strict_with_contract,
    )
    .expect("missing api falls back");
    assert_eq!(found_missing_api, expected_bundled);

    // 5. Mismatched release when client has no contract (Cargo-only build) falls back.
    let no_contract_compat = ServerCompatibility {
        client_version: "0.14.0",
        client_contract: None,
        supported_api_major: None,
        allow_version_mismatch: false,
    };
    let older_release_dir = tmp.path().join("older-release");
    write_hoisted_instance_server(&older_release_dir, "0.13.0", Some("0.13.0"), None);
    let found_older = discover_server_entry_in(
        None,
        None,
        Some(&older_release_dir),
        Some(&mac_exe),
        &[],
        None,
        no_contract_compat,
    )
    .expect("mismatched release without contract falls back");
    assert_eq!(found_older, expected_bundled);
}

#[test]
fn pick_loopback_port_falls_back_when_preferred_is_busy() {
    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let busy_port = occupied.local_addr().expect("addr").port();

    let chosen = pick_loopback_port(busy_port).expect("fallback port");
    assert_ne!(chosen, 0);
    assert_ne!(chosen, busy_port);

    drop(occupied);
    let chosen_free = pick_loopback_port(0).expect("ephemeral");
    assert_ne!(chosen_free, 0);
}

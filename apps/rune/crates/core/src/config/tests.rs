#![allow(clippy::expect_used, clippy::unwrap_used)]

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
            "my-instance",
        ],
        tmp.path(),
    )
    .expect("parse args");

    assert_eq!(opts.preferred_port, 18444);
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
    assert_eq!(opts.token_file, Some(normalize_path(Path::new("token.txt"), tmp.path())));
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
        std::slice::from_ref(&deep),
        None,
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
        std::slice::from_ref(&deep),
        None,
    )
    .expect("env");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&nm_entry).expect("canon"))
    );

    // 3. Monorepo walk beats node_modules walk.
    let found = discover_server_entry_in(None, None, None, std::slice::from_ref(&deep), None)
        .expect("monorepo");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&monorepo_entry).expect("canon"))
    );

    // 4. Falls back to node_modules if monorepo file is absent.
    fs::remove_file(&monorepo_entry).expect("rm");
    let found = discover_server_entry_in(None, None, None, std::slice::from_ref(&deep), None)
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
    let found = discover_server_entry_in(None, None, Some(&mac_exe), &roots, None)
        .expect("mac bundled");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled).expect("canon"))
    );

    // 2. Falls back to Contents/Resources/server/node_modules/@usine/server/dist/main.js.
    fs::remove_file(&mac_bundled).expect("rm mac bundled");
    let found = discover_server_entry_in(None, None, Some(&mac_exe), &roots, None)
        .expect("mac bundled nm");
    assert_eq!(
        found,
        ServerEntry::NodeScript(fs::canonicalize(&mac_bundled_nm).expect("canon"))
    );

    // 3. Sibling resources/server/dist/main.js beats workspace ancestors on Linux/Windows layout.
    let found = discover_server_entry_in(None, None, Some(&sibling_exe), &roots, None)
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
        std::slice::from_ref(&isolated_root),
        Some(wrapper_dir.to_string_lossy().as_ref()),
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
            std::slice::from_ref(&isolated_root),
            Some(symlink_dir.to_string_lossy().as_ref()),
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
            std::slice::from_ref(&isolated_root),
            Some(mjs_dir.to_string_lossy().as_ref()),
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
        std::slice::from_ref(&isolated_root),
        Some(empty_bin.to_string_lossy().as_ref()),
    )
    .expect_err("missing server");
    let msg = err.to_string();
    assert!(msg.contains(&format!("npm install -g @usine/server@{CLIENT_VERSION}")));
    assert!(msg.contains("--server-entry"));
    assert!(msg.contains("remote"));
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

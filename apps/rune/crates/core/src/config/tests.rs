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
        std::slice::from_ref(&deep),
    )
    .expect("explicit");
    assert_eq!(found, fs::canonicalize(&explicit_entry).expect("canon"));

    // 2. Env override wins over walk.
    let found = discover_server_entry_in(None, Some(&nm_entry), std::slice::from_ref(&deep))
        .expect("env");
    assert_eq!(found, fs::canonicalize(&nm_entry).expect("canon"));

    // 3. Monorepo walk beats node_modules walk.
    let found =
        discover_server_entry_in(None, None, std::slice::from_ref(&deep)).expect("monorepo");
    assert_eq!(found, fs::canonicalize(&monorepo_entry).expect("canon"));

    // 4. Falls back to node_modules if monorepo file is absent.
    fs::remove_file(&monorepo_entry).expect("rm");
    let found =
        discover_server_entry_in(None, None, std::slice::from_ref(&deep)).expect("node_modules");
    assert_eq!(found, fs::canonicalize(&nm_entry).expect("canon"));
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

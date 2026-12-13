//! Resolves compile-time build metadata (`USINE_CLIENT_VERSION`, `USINE_BUILD_CHANNEL`, and
//! optional platform signing identifiers) for `usine-rune-core`.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=USINE_RELEASE");
    println!("cargo:rerun-if-env-changed=USINE_BUILD_CHANNEL");
    println!("cargo:rerun-if-env-changed=USINE_SIGNING_TEAM");
    println!("cargo:rerun-if-env-changed=USINE_LINUX_SIGNING_KEY");
    println!("cargo:rerun-if-env-changed=USINE_WINDOWS_PUBLISHER");

    let client_version = resolve_client_version();
    println!("cargo:rustc-env=USINE_CLIENT_VERSION={client_version}");

    let build_channel = resolve_build_channel();
    println!("cargo:rustc-env=USINE_BUILD_CHANNEL={build_channel}");

    let signing_team = trimmed_env("USINE_SIGNING_TEAM");
    println!("cargo:rustc-env=USINE_SIGNING_TEAM={signing_team}");

    let linux_signing_key = trimmed_env("USINE_LINUX_SIGNING_KEY");
    println!("cargo:rustc-env=USINE_LINUX_SIGNING_KEY={linux_signing_key}");

    let windows_publisher = trimmed_env("USINE_WINDOWS_PUBLISHER");
    println!("cargo:rustc-env=USINE_WINDOWS_PUBLISHER={windows_publisher}");
}

fn resolve_client_version() -> String {
    if let Ok(release) = env::var("USINE_RELEASE") {
        let trimmed = release.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let server_pkg = manifest_dir.join("../../../server/package.json");
    println!("cargo:rerun-if-changed={}", server_pkg.display());

    if let Ok(raw) = fs::read_to_string(&server_pkg)
        && let Some(version) = parse_package_version(&raw)
    {
        return version;
    }

    env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".to_owned())
}

fn resolve_build_channel() -> &'static str {
    let raw = env::var("USINE_BUILD_CHANNEL").unwrap_or_default();
    match raw.trim().to_ascii_lowercase().as_str() {
        "stable" => "stable",
        "next" => "next",
        _ => "dev",
    }
}

fn trimmed_env(name: &str) -> String {
    env::var(name)
        .ok()
        .map(|val| val.trim().to_owned())
        .unwrap_or_default()
}

fn parse_package_version(json_text: &str) -> Option<String> {
    for line in json_text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("\"version\"") {
            let after_colon = rest.trim_start().strip_prefix(':')?.trim();
            let quoted = after_colon.trim_end_matches(',').trim();
            if quoted.starts_with('"') && quoted.ends_with('"') && quoted.len() >= 2 {
                let version = &quoted[1..quoted.len() - 1];
                if !version.is_empty() {
                    return Some(version.to_owned());
                }
            }
        }
    }
    None
}

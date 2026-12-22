//! Resolves the release, API fingerprint, channel, and signing identifiers for `usine-rune-core`.

// Build scripts receive their inputs through the environment.
#![allow(clippy::disallowed_methods)]

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() -> Result<(), String> {
    println!("cargo:rerun-if-env-changed=USINE_RELEASE");
    println!("cargo:rerun-if-env-changed=USINE_API_CONTRACT_HASH");
    println!("cargo:rerun-if-env-changed=USINE_BUILD_CHANNEL");
    println!("cargo:rerun-if-env-changed=USINE_SIGNING_TEAM");
    println!("cargo:rerun-if-env-changed=USINE_LINUX_SIGNING_KEY");
    println!("cargo:rerun-if-env-changed=USINE_WINDOWS_PUBLISHER");

    let client_version = resolve_client_version();
    println!("cargo:rustc-env=USINE_CLIENT_VERSION={client_version}");

    if let Some(contract) = resolve_contract()? {
        println!("cargo:rustc-env=USINE_API_CONTRACT_HASH={contract}");
    }

    let build_channel = resolve_build_channel();
    println!("cargo:rustc-env=USINE_BUILD_CHANNEL={build_channel}");

    let signing_team = trimmed_env("USINE_SIGNING_TEAM");
    println!("cargo:rustc-env=USINE_SIGNING_TEAM={signing_team}");

    let linux_signing_key = trimmed_env("USINE_LINUX_SIGNING_KEY");
    if !linux_signing_key.is_empty()
        && (linux_signing_key.len() != 64
            || !linux_signing_key
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    {
        return Err(
            "USINE_LINUX_SIGNING_KEY must be 64 lowercase hexadecimal digits (raw 32-byte Ed25519 public key)."
                .to_owned(),
        );
    }
    println!("cargo:rustc-env=USINE_LINUX_SIGNING_KEY={linux_signing_key}");

    let windows_publisher = trimmed_env("USINE_WINDOWS_PUBLISHER");
    println!("cargo:rustc-env=USINE_WINDOWS_PUBLISHER={windows_publisher}");
    Ok(())
}

fn resolve_contract() -> Result<Option<String>, String> {
    let raw = match env::var("USINE_API_CONTRACT_HASH") {
        Ok(value) => value,
        Err(env::VarError::NotPresent) => {
            // Read at run time: a build script cached from another checkout keeps its own path.
            let path = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default())
                .join("../../../../packages/api/dist/contract.txt");
            println!("cargo:rerun-if-changed={}", path.display());
            match fs::read_to_string(&path) {
                Ok(value) => value,
                // Cargo-only checkouts have no generated API artifacts.
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(err) => return Err(format!("Could not read {}: {err}", path.display())),
            }
        }
        Err(err) => return Err(format!("Could not read USINE_API_CONTRACT_HASH: {err}")),
    };
    let contract = raw.trim();
    if contract.len() != 16
        || !contract
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("The API fingerprint must contain 16 lowercase hex digits.".to_owned());
    }
    Ok(Some(contract.to_owned()))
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

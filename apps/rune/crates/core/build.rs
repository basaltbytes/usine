//! Resolves `USINE_CLIENT_VERSION` at compile time from `USINE_RELEASE` (release builds) or
//! `apps/server/package.json` (monorepo builds), falling back to `CARGO_PKG_VERSION`.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=USINE_RELEASE");

    if let Ok(release) = env::var("USINE_RELEASE") {
        let trimmed = release.trim();
        if !trimmed.is_empty() {
            println!("cargo:rustc-env=USINE_CLIENT_VERSION={trimmed}");
            return;
        }
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let server_pkg = manifest_dir.join("../../../server/package.json");
    println!("cargo:rerun-if-changed={}", server_pkg.display());

    if let Ok(raw) = fs::read_to_string(&server_pkg)
        && let Some(version) = parse_package_version(&raw)
    {
        println!("cargo:rustc-env=USINE_CLIENT_VERSION={version}");
        return;
    }

    let fallback = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".to_owned());
    println!("cargo:rustc-env=USINE_CLIENT_VERSION={fallback}");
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

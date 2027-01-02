//! Runtime environment inputs for the desktop app.

#![allow(clippy::disallowed_methods)]

use std::path::PathBuf;

pub const SERVER_ENTRY_ENV: &str = "USINE_SERVER_ENTRY";
pub const REMOTE_TOKEN_ENV: &str = "USINE_TOKEN";
pub const DISABLE_UPDATES_ENV: &str = "USINE_DISABLE_UPDATES";
pub const UPDATE_BASE_URL_ENV: &str = "USINE_UPDATE_BASE_URL";
/// Has an app that an update starts wait until its standard input closes.
pub(crate) const SUCCESSOR_ENV: &str = "USINE_DESKTOP_SUCCESSOR";

pub fn server_entry() -> Option<PathBuf> {
    std::env::var_os(SERVER_ENTRY_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn remote_token() -> Option<String> {
    std::env::var(REMOTE_TOKEN_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

pub fn disable_updates() -> Option<String> {
    std::env::var(DISABLE_UPDATES_ENV).ok()
}

pub fn update_base_url() -> Option<String> {
    std::env::var(UPDATE_BASE_URL_ENV).ok()
}

/// Whether the environment has a proxy for `https` addresses, which `reqwest` then uses.
pub(crate) fn has_https_proxy() -> bool {
    let names = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
    let mut values = names.into_iter().filter_map(std::env::var_os);
    values.any(|value| !value.is_empty())
}

/// The hosts that need no proxy, separated by commas.
pub(crate) fn no_proxy() -> Option<String> {
    let value = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy"));
    value.ok()
}

pub(crate) fn is_successor() -> bool {
    std::env::var_os(SUCCESSOR_ENV).is_some()
}

pub fn rooted_scratch() -> bool {
    std::env::var_os("RUNE_DIRS_ROOT").is_some_and(|value| !value.is_empty())
}

pub fn home() -> Option<String> {
    std::env::var("HOME").ok()
}

#[cfg(all(test, target_os = "macos"))]
pub fn test_keychain() -> Option<PathBuf> {
    std::env::var_os("USINE_TEST_KEYCHAIN").map(PathBuf::from)
}

/// The TypeScript compiler, for a test that CI runs with one.
#[cfg(test)]
pub fn test_tsc() -> Option<PathBuf> {
    std::env::var_os("USINE_TEST_TSC").map(PathBuf::from)
}

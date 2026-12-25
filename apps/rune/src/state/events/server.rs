//! What a server snapshot changes.

use usine_rune_core::commands::ServerSnapshot;

/// Returns `true` when `next` targets a different local instance folder or remote origin than `prev`.
pub(super) fn server_target_changed(prev: &ServerSnapshot, next: &ServerSnapshot) -> bool {
    match (&prev.remote_origin, &next.remote_origin) {
        (None, None) => prev.instance_dir != next.instance_dir,
        (Some(prev_host), Some(next_host)) => {
            if !prev_host.eq_ignore_ascii_case(next_host) {
                return true;
            }
            match (prev.url.as_deref(), next.url.as_deref()) {
                (Some(a), Some(b)) => !a
                    .trim()
                    .trim_end_matches('/')
                    .eq_ignore_ascii_case(b.trim().trim_end_matches('/')),
                _ => false,
            }
        }
        (None, Some(_)) | (Some(_), None) => true,
    }
}

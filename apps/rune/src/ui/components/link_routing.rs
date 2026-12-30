//! In-app route resolution for `uiUrl` and root-relative links, plus strict HTTP(S) external opens.

mod address;

pub(crate) use address::{percent_encode, web_path};

use std::net::Ipv6Addr;

use rune::Tx;
use usine_rune_core::api::types::{FactoryOverview, ProjectView};

use crate::commands::{CommandCall, ids, page_call};
use crate::state::{AppState, Route};

#[derive(Clone, Debug, PartialEq, Eq)]
enum ParsedHost {
    Name(String),
    Ipv6(Ipv6Addr),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedOrigin {
    scheme: &'static str,
    host: ParsedHost,
    port: u16,
}

/// Returns whether `url` uses an explicit `http://` or `https://` scheme (case-insensitive).
pub(crate) fn is_http_or_https_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
        || trimmed
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
}

/// Returns whether `url` is a root-relative path (`/foo`) and not a protocol-relative URL (`//foo`).
pub(crate) fn is_root_relative_link(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with('/')
        && !trimmed.starts_with("//")
        && !trimmed.contains('\\')
        && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn parse_http_url(raw: &str) -> Option<(ParsedOrigin, &str)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }

    let (scheme, default_port, rest) = if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
    {
        ("http", 80u16, &trimmed[7..])
    } else if trimmed
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        ("https", 443u16, &trimmed[8..])
    } else {
        return None;
    };

    let tail_start = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(tail_start);
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return None;
    }

    let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6_str, after_close) = after_open.split_once(']')?;
        let ipv6 = ipv6_str.parse::<Ipv6Addr>().ok()?;
        let port = parse_optional_port(after_close, default_port)?;
        (ParsedHost::Ipv6(ipv6), port)
    } else {
        if authority.contains(['[', ']']) {
            return None;
        }
        let (host_str, port_part) = match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        if host_str.is_empty() || host_str.contains([':', '%']) {
            return None;
        }
        let port = match port_part {
            None | Some("") => default_port,
            Some(p) => parse_port_digits(p)?,
        };
        (ParsedHost::Name(host_str.to_ascii_lowercase()), port)
    };

    Some((ParsedOrigin { scheme, host, port }, tail))
}

fn parse_optional_port(after_host: &str, default_port: u16) -> Option<u16> {
    if after_host.is_empty() {
        return Some(default_port);
    }
    let port_str = after_host.strip_prefix(':')?;
    if port_str.is_empty() {
        return Some(default_port);
    }
    parse_port_digits(port_str)
}

fn parse_port_digits(raw: &str) -> Option<u16> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = raw.parse::<u16>().ok()?;
    (port > 0).then_some(port)
}

fn split_path_query(tail: &str) -> (&str, Option<&str>) {
    let without_frag = tail.split_once('#').map_or(tail, |(before, _)| before);
    match without_frag.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (without_frag, None),
    }
}

fn extract_path_and_query<'a>(
    url: &'a str,
    ui_url: Option<&str>,
) -> Option<(&'a str, Option<&'a str>)> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if is_root_relative_link(trimmed) {
        return Some(split_path_query(trimmed));
    }
    let raw_ui_url = ui_url?;
    let (ui_origin, _) = parse_http_url(raw_ui_url)?;
    let (url_origin, tail) = parse_http_url(trimmed)?;
    if url_origin != ui_origin {
        return None;
    }
    Some(split_path_query(tail))
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str, plus_as_space: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if plus_as_space && b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%' {
            let hi = hex_nibble(*bytes.get(i + 1)?)?;
            let lo = hex_nibble(*bytes.get(i + 2)?)?;
            let decoded = (hi << 4) | lo;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            if b == 0 {
                return None;
            }
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn query_param(raw_query: Option<&str>, target_key: &str) -> Option<String> {
    let query = raw_query?;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        if let Some(key) = percent_decode(raw_k, true)
            && key == target_key
        {
            return percent_decode(raw_v, true);
        }
    }
    None
}

fn fallback_project_repository(project: &ProjectView) -> Option<String> {
    if let Some(first) = project.repositories.iter().find(|r| !r.trim().is_empty()) {
        return Some(first.trim().to_owned());
    }
    let primary = project.repository.trim();
    (!primary.is_empty()).then(|| primary.to_owned())
}

/// What the app shows for an address of the web app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InAppPage {
    Route(Route),
    /// The ID of a conversation.
    Conversation(String),
}

/// The conversation that the web app shows over the page, for `?conversation=<id>`.
fn linked_conversation(raw_query: Option<&str>) -> Option<String> {
    let id = query_param(raw_query, "conversation")?;
    // These two stand for the list and for the form that starts a conversation.
    (!matches!(id.as_str(), "" | "inbox" | "new")).then_some(id)
}

/// Reads a link to a page of the app: the decoded parts of its path, and its query.
fn page_address<'a>(url: &'a str, ui_url: Option<&str>) -> Option<(Vec<String>, Option<&'a str>)> {
    let (raw_path, raw_query) = extract_path_and_query(url, ui_url)?;
    if raw_path.contains('\\') {
        return None;
    }

    let trimmed = raw_path
        .strip_prefix('/')
        .unwrap_or(raw_path)
        .trim_end_matches('/');
    let mut segments = Vec::new();
    if trimmed.is_empty() {
        return Some((segments, raw_query));
    }
    for raw_seg in trimmed.split('/') {
        if raw_seg.is_empty() {
            return None;
        }
        let decoded = percent_decode(raw_seg, false)?;
        if decoded.is_empty() || decoded == "." || decoded == ".." {
            return None;
        }
        segments.push(decoded);
    }
    Some((segments, raw_query))
}

/// Resolves a root-relative path (`/runs/...`) or an absolute URL matching `ui_url`'s origin into
/// a page of the desktop app.
pub fn resolve_in_app_route(
    url: &str,
    ui_url: Option<&str>,
    projects: &[ProjectView],
) -> Option<InAppPage> {
    let (segments, raw_query) = page_address(url, ui_url)?;
    let refs: Vec<&str> = segments.iter().map(String::as_str).collect();
    if refs.is_empty()
        && let Some(id) = linked_conversation(raw_query)
    {
        return Some(InAppPage::Conversation(id));
    }
    route_at(refs.as_slice(), raw_query, projects).map(InAppPage::Route)
}

fn route_at(segments: &[&str], raw_query: Option<&str>, projects: &[ProjectView]) -> Option<Route> {
    match segments {
        [] => Some(Route::Overview),
        ["projects", "new"] => Some(Route::NewProject),
        ["projects", project] | ["projects", project, "board"] => Some(Route::Board {
            project: (*project).to_owned(),
        }),
        ["projects", project, "tasks"] => Some(Route::Tasks {
            project: (*project).to_owned(),
        }),
        ["projects", project, "tasks", num_str] => {
            if !num_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let number = num_str.parse::<u64>().ok()?;
            let repository = query_param(raw_query, "repository")
                .map(|r| r.trim().to_owned())
                .filter(|r| !r.is_empty())
                .or_else(|| {
                    projects
                        .iter()
                        .find(|p| p.project_id().as_ref() == *project)
                        .and_then(fallback_project_repository)
                })?;
            Some(Route::TaskDetail {
                project: (*project).to_owned(),
                repository,
                number,
            })
        }
        ["projects", project, "loops"] => Some(Route::Loops {
            project: (*project).to_owned(),
        }),
        ["projects", project, "settings"] => Some(Route::ProjectSettings {
            project: (*project).to_owned(),
        }),
        ["projects", project, "settings", "repositories", owner, name] => {
            Some(Route::ProjectRepository {
                project: (*project).to_owned(),
                repository: format!("{owner}/{name}"),
            })
        }
        ["projects", project, "access"] => Some(Route::ProjectAccess {
            project: (*project).to_owned(),
        }),
        ["projects", project, "access", binding] => Some(Route::ProjectBinding {
            project: (*project).to_owned(),
            binding: (*binding).to_owned(),
        }),
        ["projects", project, "history"] => Some(Route::ProjectHistory {
            project: (*project).to_owned(),
        }),
        ["projects", project, "runs", run_id] => Some(Route::RunDetail {
            project: Some((*project).to_owned()),
            run_id: (*run_id).to_owned(),
        }),
        ["runs", run_id] => Some(Route::RunDetail {
            project: None,
            run_id: (*run_id).to_owned(),
        }),
        ["conversations"] => Some(Route::Conversations),
        ["setup"] => Some(Route::Setup),
        ["tokens"] => Some(Route::Tokens),
        ["app-settings"] => Some(Route::AppSettings),
        ["members"] | ["settings", "members"] => Some(Route::Members),
        ["settings"] | ["configuration", "settings"] => Some(Route::InstanceSettings),
        ["configuration", "settings", "repositories", owner, name] => {
            Some(Route::InstanceRepository {
                repository: format!("{owner}/{name}"),
            })
        }
        // The web UI has these under `configuration`. Older links have them under `settings`.
        ["configuration" | "settings", page @ ..] => instance_route(page),
        _ => None,
    }
}

fn instance_route(page: &[&str]) -> Option<Route> {
    Some(match page {
        ["agents"] => Route::Agents,
        ["agents", agent] => Route::AgentDetail {
            agent: (*agent).to_owned(),
        },
        ["workers"] => Route::Workers,
        ["workers", worker] => Route::WorkerDetail {
            worker: (*worker).to_owned(),
        },
        ["plugins"] => Route::Plugins,
        ["plugins", name] => Route::PluginDetail {
            name: (*name).to_owned(),
        },
        ["access"] => Route::InstanceAccess,
        ["access", binding] => Route::InstanceBinding {
            binding: (*binding).to_owned(),
        },
        ["history"] => Route::InstanceHistory,
        _ => return None,
    })
}

/// The command that opens the page of the Markdown link `url`, or `None` when the link leaves the app.
pub(crate) fn in_app_link(state: &AppState, url: &str) -> Option<CommandCall> {
    // A copied link has the address that the app connects to, which can differ from the public one.
    let origins = [state.ui_url(), state.server.url.as_deref()];
    // A loop has no route of its own: it opens in a drawer over the loops of its project.
    if let Some((path, _)) = origins.iter().find_map(|origin| page_address(url, *origin))
        && let [projects, project, loops, name] = path.as_slice()
        && projects == "projects"
        && loops == "loops"
    {
        return Some(ids::LOOP_OPEN.on(format!("{project}/{name}")));
    }
    let projects = state
        .overview
        .as_ref()
        .map_or(&[][..], FactoryOverview::projects);
    let mut origins = origins.into_iter();
    let page = origins.find_map(|origin| resolve_in_app_route(url, origin, projects))?;
    Some(match page {
        InAppPage::Route(route) => page_call(&route),
        InAppPage::Conversation(id) => ids::CONVERSATION_OPEN.on(id),
    })
}

/// Routes a Markdown link in-place when it targets an in-app route (root-relative or matching the
/// connected instance's `uiUrl` origin); otherwise opens strict `http:`/`https:` links externally.
pub fn open_markdown_link(state: &mut AppState, url: &str, tx: &mut Tx) {
    if let Some(link) = in_app_link(state, url) {
        if state.follow_from_cover(link, tx) {
            tx.instant();
        }
        return;
    }
    open_external_url(state, url, tx);
}

/// Opens an external HTTP(S) URL via Rune's host launcher, refusing all other schemes with a toast.
pub fn open_external_url(state: &mut AppState, url: &str, tx: &mut Tx) {
    let trimmed = url.trim();
    if !is_http_or_https_url(trimmed) {
        state.push_toast_tx("Refused to open non-HTTP(S) link", true, tx);
        return;
    }
    if let Err(err) = tx.open_url(trimmed) {
        state.push_toast_tx(format!("Could not open link: {err}"), true, tx);
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use usine_rune_core::api::types::{AuthInfoView, BoardView, ProjectView};

    use super::{InAppPage, open_external_url, open_markdown_link};
    use crate::state::{AppState, Route};

    fn project(id: &str, repository: &str) -> ProjectView {
        ProjectView {
            id: Some(id.to_owned()),
            name: Some(id.to_owned()),
            repository: repository.to_owned(),
            repositories: vec![repository.to_owned()],
            status: "active".to_owned(),
            board: BoardView::default(),
            runs: None,
            uncarded_runs: None,
            labels: None,
            preflight_findings: Vec::new(),
            can: None,
        }
    }

    fn empty_view(_: &AppState, _cx: &mut Cx<AppState>) -> El {
        col().w(320.0).h(200.0)
    }

    fn resolve_in_app_route(
        url: &str,
        ui_url: Option<&str>,
        projects: &[ProjectView],
    ) -> Option<Route> {
        match super::resolve_in_app_route(url, ui_url, projects)? {
            InAppPage::Route(route) => Some(route),
            InAppPage::Conversation(id) => panic!("{url} opens the conversation {id}"),
        }
    }

    #[test]
    fn resolves_all_in_app_web_routes_for_ui_url_and_root_relative_paths() {
        let projects = vec![project("p", "o/r")];
        let ui = Some("https://usine.example.com/");

        assert_eq!(
            resolve_in_app_route("/", None, &projects),
            Some(Route::Overview)
        );
        assert_eq!(
            resolve_in_app_route("https://usine.example.com", ui, &projects),
            Some(Route::Overview)
        );
        assert_eq!(
            resolve_in_app_route("HTTPS://USINE.EXAMPLE.COM:443/projects/p", ui, &projects),
            Some(Route::Board {
                project: "p".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/projects/p/board/", None, &projects),
            Some(Route::Board {
                project: "p".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/projects/p/tasks", None, &projects),
            Some(Route::Tasks {
                project: "p".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route(
                "https://usine.example.com/projects/p/tasks/12?repository=o/r",
                ui,
                &[],
            ),
            Some(Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            })
        );
        assert_eq!(
            resolve_in_app_route(
                "https://usine.example.com/projects/p/tasks/12?foo=1&repository=acme%2Fcore#comments",
                ui,
                &[],
            ),
            Some(Route::TaskDetail {
                project: "p".to_owned(),
                repository: "acme/core".to_owned(),
                number: 12,
            })
        );
        // Falls back to project's sole/first repository when `?repository` is absent.
        assert_eq!(
            resolve_in_app_route("/projects/p/tasks/12", None, &projects),
            Some(Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            })
        );
        // Returns None when neither `?repository` nor a matching project can supply a repo.
        assert_eq!(
            resolve_in_app_route("/projects/unknown/tasks/12", None, &projects),
            None
        );
        assert_eq!(
            resolve_in_app_route("/projects/p/loops", None, &projects),
            Some(Route::Loops {
                project: "p".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/projects/p/settings", None, &projects),
            Some(Route::ProjectSettings {
                project: "p".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/projects/p/runs/run-7", None, &projects),
            Some(Route::RunDetail {
                project: Some("p".to_owned()),
                run_id: "run-7".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/runs/run-42", None, &projects),
            Some(Route::RunDetail {
                project: None,
                run_id: "run-42".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/conversations", None, &projects),
            Some(Route::Conversations)
        );
        assert_eq!(
            resolve_in_app_route("/setup", None, &projects),
            Some(Route::Setup)
        );
        assert_eq!(
            resolve_in_app_route("/tokens", None, &projects),
            Some(Route::Tokens)
        );
        assert_eq!(
            resolve_in_app_route("/settings", None, &projects),
            Some(Route::InstanceSettings)
        );
        assert_eq!(
            resolve_in_app_route("/settings/agents", None, &projects),
            Some(Route::Agents)
        );
        assert_eq!(
            resolve_in_app_route("/settings/agents/coder%201", None, &projects),
            Some(Route::AgentDetail {
                agent: "coder 1".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/settings/workers", None, &projects),
            Some(Route::Workers)
        );
        assert_eq!(
            resolve_in_app_route("/settings/workers/local-docker", None, &projects),
            Some(Route::WorkerDetail {
                worker: "local-docker".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/settings/plugins", None, &projects),
            Some(Route::Plugins)
        );
        assert_eq!(
            resolve_in_app_route("/settings/plugins/github", None, &projects),
            Some(Route::PluginDetail {
                name: "github".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route("/settings/members", None, &projects),
            Some(Route::Members)
        );
        assert_eq!(
            resolve_in_app_route("/settings/access", None, &projects),
            Some(Route::InstanceAccess)
        );
        assert_eq!(
            resolve_in_app_route("/settings/history", None, &projects),
            Some(Route::InstanceHistory)
        );
    }

    #[test]
    fn rejects_mismatched_origins_protocol_relative_and_ipv6_normalizes() {
        let projects = vec![project("p", "o/r")];
        let ui = Some("https://usine.example.com");

        // Mismatched scheme, port, host, or credential-bearing authority must not match.
        assert_eq!(
            resolve_in_app_route("http://usine.example.com/runs/r1", ui, &projects),
            None
        );
        assert_eq!(
            resolve_in_app_route("https://usine.example.com:8443/runs/r1", ui, &projects),
            None
        );
        assert_eq!(
            resolve_in_app_route("https://github.com/o/r/pull/3", ui, &projects),
            None
        );
        assert_eq!(
            resolve_in_app_route(
                "https://usine.example.com@evil.example/runs/r1",
                ui,
                &projects
            ),
            None
        );
        assert_eq!(
            resolve_in_app_route("//usine.example.com/runs/r1", ui, &projects),
            None
        );
        assert_eq!(
            resolve_in_app_route("https://usine.example.com/runs/r1", None, &projects),
            None
        );

        // HTTP default port :80 and IPv6 loopback normalization match accurately.
        assert_eq!(
            resolve_in_app_route(
                "http://LOCALHOST:80/runs/r2",
                Some("http://localhost"),
                &projects,
            ),
            Some(Route::RunDetail {
                project: None,
                run_id: "r2".to_owned(),
            })
        );
        assert_eq!(
            resolve_in_app_route(
                "http://[0:0:0:0:0:0:0:1]:7331/runs/r3",
                Some("http://[::1]:7331"),
                &projects,
            ),
            Some(Route::RunDetail {
                project: None,
                run_id: "r3".to_owned(),
            })
        );
    }

    #[test]
    fn open_markdown_link_routes_ui_url_and_relative_in_place_and_enforces_http_only_external() {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-links"), None);
        state.auth_info = Some(AuthInfoView {
            github: true,
            ui_url: Some("https://usine.example.com".to_owned()),
        });

        let mut rt = Runtime::new(state, empty_view, (320.0, 200.0), Env::new(true, 1.0));
        rt.frame(0.0);

        // 1. `<uiUrl>/projects/p/tasks/12?repository=o/r` navigates in place with 0 open_url calls.
        rt.update(|s, tx| {
            open_markdown_link(
                s,
                "https://usine.example.com/projects/p/tasks/12?repository=o/r",
                tx,
            );
        });
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            }
        );
        assert!(rt.take_url_requests().is_empty());

        // 2. Root-relative `/runs/run-42` navigates in place with 0 open_url calls.
        rt.update(|s, tx| {
            open_markdown_link(s, "/runs/run-42", tx);
        });
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-42".to_owned(),
            }
        );
        assert!(rt.take_url_requests().is_empty());

        // 3. External `https://github.com/o/r/pull/3` leaves route unchanged and records request.
        rt.update(|s, tx| {
            open_markdown_link(s, "https://github.com/o/r/pull/3", tx);
        });
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-42".to_owned(),
            }
        );
        assert_eq!(
            rt.take_url_requests(),
            vec!["https://github.com/o/r/pull/3".to_owned()]
        );

        // 4. Dangerous/non-HTTP(S) schemes leave route unchanged, record 0 URLs, and toast errors.
        for blocked in [
            "file:///etc/passwd",
            "FILE:///etc/passwd",
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "mailto:ops@example.com",
        ] {
            rt.state.toast_stack = rune_kit::ToastStack::default();
            rt.update(|s, tx| {
                open_markdown_link(s, blocked, tx);
            });
            assert_eq!(
                rt.state.route,
                Route::RunDetail {
                    project: None,
                    run_id: "run-42".to_owned(),
                },
                "blocked link {blocked} must not change route"
            );
            assert!(
                rt.take_url_requests().is_empty(),
                "blocked link {blocked} must never call tx.open_url"
            );
            assert!(
                rt.state.has_error_toast("non-HTTP(S)"),
                "blocked link {blocked} must push an error toast"
            );
        }

        // 5. Case-insensitive uppercase `HTTPS://` external URL succeeds cleanly.
        rt.update(|s, tx| {
            open_external_url(s, "HTTPS://github.com/o/r/issues/9", tx);
        });
        assert_eq!(
            rt.take_url_requests(),
            vec!["https://github.com/o/r/issues/9".to_owned()]
        );
    }
}

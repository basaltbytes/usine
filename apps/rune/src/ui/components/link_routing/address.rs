//! The addresses of the app's pages in the web UI, the reverse of
//! [`resolve_in_app_route`](super::resolve_in_app_route).

use crate::state::Route;

/// Encodes `text` as one part of a path, or as the value of a query parameter.
pub(crate) fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The address of `route` in the web UI, from the root of the instance. Returns `None` for a page
/// that the web UI doesn't have, such as a run of no known project. The app's own settings have an
/// address although only the app opens it, so that their link works in a conversation.
pub(crate) fn web_path(route: &Route) -> Option<String> {
    let encode = percent_encode;
    let in_project =
        |project: &str, page: &str| Some(format!("/projects/{}{page}", encode(project)));
    let fixed = |path: &str| Some(path.to_owned());
    // The owner and the name are two parts of the path.
    let repository_page = |repository: &str| {
        let parts: Vec<String> = repository.split('/').map(encode).collect();
        format!("/settings/repositories/{}", parts.join("/"))
    };
    match route {
        Route::Overview => fixed("/"),
        Route::Conversations => fixed("/conversations"),
        Route::Setup => fixed("/setup"),
        Route::Members => fixed("/members"),
        Route::Tokens => fixed("/tokens"),
        Route::AppSettings => fixed("/app-settings"),
        Route::NewProject => fixed("/projects/new"),
        Route::Board { project } => in_project(project, ""),
        Route::Tasks { project } => in_project(project, "/tasks"),
        Route::TaskDetail {
            project,
            repository,
            number,
        } => {
            let page = format!("/tasks/{number}?repository={}", encode(repository));
            in_project(project, &page)
        }
        Route::RunDetail { project, run_id } => {
            in_project(project.as_deref()?, &format!("/runs/{}", encode(run_id)))
        }
        Route::Loops { project } => in_project(project, "/loops"),
        Route::ProjectSettings { project } => in_project(project, "/settings"),
        Route::ProjectRepository {
            project,
            repository,
        } => in_project(project, &repository_page(repository)),
        Route::ProjectAccess { project } => in_project(project, "/access"),
        Route::ProjectBinding { project, binding } => {
            in_project(project, &format!("/access/{}", encode(binding)))
        }
        Route::ProjectHistory { project } => in_project(project, "/history"),
        Route::Agents => fixed("/configuration/agents"),
        Route::AgentDetail { agent } => Some(format!("/configuration/agents/{}", encode(agent))),
        Route::Workers => fixed("/configuration/workers"),
        Route::WorkerDetail { worker } => {
            Some(format!("/configuration/workers/{}", encode(worker)))
        }
        Route::Plugins => fixed("/configuration/plugins"),
        Route::PluginDetail { name } => Some(format!("/configuration/plugins/{}", encode(name))),
        Route::InstanceSettings => fixed("/configuration/settings"),
        Route::InstanceRepository { repository } => {
            Some(format!("/configuration{}", repository_page(repository)))
        }
        Route::InstanceAccess => fixed("/configuration/access"),
        Route::InstanceBinding { binding } => {
            Some(format!("/configuration/access/{}", encode(binding)))
        }
        Route::InstanceHistory => fixed("/configuration/history"),
        Route::NewInstanceRule | Route::InstanceRule { .. } | Route::PluginPage { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::{InAppPage, resolve_in_app_route};
    use super::web_path;
    use crate::state::Route;

    /// Catches a copied link that opens another page of the app, or none, and one that the web UI
    /// has no page for.
    #[test]
    fn a_copied_address_opens_the_page_that_it_was_copied_from() {
        let project = || "core".to_owned();
        let repository = || "acme/core".to_owned();
        let pages = [
            (Route::Overview, "/"),
            (Route::Conversations, "/conversations"),
            (Route::Setup, "/setup"),
            (Route::Members, "/members"),
            (Route::Tokens, "/tokens"),
            (Route::AppSettings, "/app-settings"),
            (Route::NewProject, "/projects/new"),
            (Route::Board { project: project() }, "/projects/core"),
            (Route::Tasks { project: project() }, "/projects/core/tasks"),
            (
                Route::TaskDetail {
                    project: project(),
                    repository: repository(),
                    number: 142,
                },
                "/projects/core/tasks/142?repository=acme%2Fcore",
            ),
            (
                Route::RunDetail {
                    project: Some(project()),
                    run_id: "4f2a".to_owned(),
                },
                "/projects/core/runs/4f2a",
            ),
            (Route::Loops { project: project() }, "/projects/core/loops"),
            (
                Route::ProjectSettings { project: project() },
                "/projects/core/settings",
            ),
            (
                Route::ProjectRepository {
                    project: project(),
                    repository: repository(),
                },
                "/projects/core/settings/repositories/acme/core",
            ),
            (
                Route::ProjectAccess { project: project() },
                "/projects/core/access",
            ),
            (
                Route::ProjectBinding {
                    project: project(),
                    binding: "ops/admin".to_owned(),
                },
                "/projects/core/access/ops%2Fadmin",
            ),
            (
                Route::ProjectHistory { project: project() },
                "/projects/core/history",
            ),
            (Route::Agents, "/configuration/agents"),
            (
                Route::AgentDetail {
                    agent: "coder 1".to_owned(),
                },
                "/configuration/agents/coder%201",
            ),
            (Route::Workers, "/configuration/workers"),
            (
                Route::WorkerDetail {
                    worker: "local-docker".to_owned(),
                },
                "/configuration/workers/local-docker",
            ),
            (Route::Plugins, "/configuration/plugins"),
            (
                Route::PluginDetail {
                    name: "github".to_owned(),
                },
                "/configuration/plugins/github",
            ),
            (Route::InstanceSettings, "/configuration/settings"),
            (
                Route::InstanceRepository {
                    repository: repository(),
                },
                "/configuration/settings/repositories/acme/core",
            ),
            (Route::InstanceAccess, "/configuration/access"),
            (
                Route::InstanceBinding {
                    binding: "ada".to_owned(),
                },
                "/configuration/access/ada",
            ),
            (Route::InstanceHistory, "/configuration/history"),
        ];
        for (route, path) in pages {
            assert_eq!(web_path(&route).as_deref(), Some(path));
            let page = Some(InAppPage::Route(route));
            assert_eq!(resolve_in_app_route(path, None, &[]), page, "{path}");
        }
    }
}

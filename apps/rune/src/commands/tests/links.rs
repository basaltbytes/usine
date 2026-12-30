//! `link.copy` from a key, through to the clipboard.

use usine_rune_core::api::types::AuthInfoView;

use super::*;

/// Presses the key of `link.copy:<page>` on Overview, beside the projects core and billing. Returns
/// what the key copies.
fn copied(page: &str, auth_info: Option<AuthInfoView>) -> Option<String> {
    let (mut rt, _sent) = open("sidebar", json!({ "mod+j": format!("link.copy:{page}") }));
    rt.state.server.url = Some("http://127.0.0.1:4400".to_owned());
    rt.state.auth_info = auth_info;
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    press(&mut rt, shortcut('j'));
    clipboard.text().map(|text| text.to_string())
}

/// Catches a page whose command lost its address or has that of another page, a run that goes to the
/// project of its loop though the command names another one, and one that loses its project.
#[test]
fn a_key_copies_the_address_of_the_page_that_its_command_opens() {
    for (page, path) in [
        ("nav.overview", "/"),
        ("nav.agents", "/configuration/agents"),
        ("nav.members", "/members"),
        ("settings.open", "/app-settings"),
        ("nav.board:core", "/projects/core"),
        ("nav.tasks:billing", "/projects/billing/tasks"),
        (
            "task.open:core/acme/core#135",
            "/projects/core/tasks/135?repository=acme%2Fcore",
        ),
        ("run.open:/run-31", "/projects/billing/runs/run-31"),
        ("run.open:core/run-31", "/projects/core/runs/run-31"),
        ("run.open-page:core/run-31", "/projects/core/runs/run-31"),
        ("agent.open:coder 1", "/configuration/agents/coder%201"),
        (
            "loop.open:billing/implement",
            "/projects/billing/loops/implement",
        ),
        ("conversation.open:conv-3", "/?conversation=conv-3"),
    ] {
        let copied = copied(page, None);
        let address = format!("http://127.0.0.1:4400{path}");
        assert_eq!(copied, Some(address), "{page}");
    }
}

/// Catches a key that replaces what is on the clipboard though the web UI doesn't have the page, or
/// though the server has no web UI.
#[test]
fn a_key_copies_nothing_for_a_page_without_an_address() {
    let no_web = AuthInfoView {
        github: false,
        ui_url: None,
    };
    for (page, auth_info) in [
        ("run.open:/unknown", None),
        ("rule.new", None),
        ("nav.board:core", Some(no_web)),
    ] {
        assert_eq!(copied(page, auth_info), None, "{page}");
    }
}

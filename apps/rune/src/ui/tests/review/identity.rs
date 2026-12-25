//! Whose comments the page shows, keeps, and sends.

use super::*;
use crate::state::PendingConnectionSwitch;
use usine_rune_core::config::SavedConnection;
use usine_rune_core::keychain::KeychainStatus;

/// Opens the scene's task on another instance, which no saved connection has.
fn open_on(rt: &mut Runtime<AppState>, dir: &str) {
    let mut server = rt.state.server.clone();
    server.instance_dir = dir.into();
    apply(rt, BackendEvent::ServerStatusChanged(server.clone()));
    files(&mut rt.state);
    rt.state.server = server;
    sign_in(rt, MEMBER);
}

/// Runs the command that sends all comments, and returns what went out.
fn send_all(rt: &mut Runtime<AppState>, rx: &mut Commands) -> Vec<AppCommand> {
    sent(rx);
    rt.update(|s, tx| {
        s.run_command(ids::DIFF_SEND, tx);
    });
    settle(rt);
    sent(rx)
}

/// Catches a comment that another member, or the same member on another instance, sees or sends.
#[test]
fn a_comment_belongs_to_one_member_of_one_instance() {
    let (mut writer, mut disk) = page(|_| ());
    comment(
        &mut writer.state,
        (REDUCER, 115, 115),
        supervisor(),
        "Why sort?",
    );
    let (mut rt, mut rx) = restarted(saved(&mut disk));
    let home = rt.state.server.instance_dir.clone();
    assert!(shows(&rt, "Why sort?"));

    sign_in(&mut rt, MEMBER + 1);
    assert!(!shows(&rt, "Why sort?") && rt.find("review-send").is_none());
    assert!(send_all(&mut rt, &mut rx).is_empty());

    open_on(&mut rt, "/tmp/another-instance");
    assert!(!shows(&rt, "Why sort?") && rt.find("review-send").is_none());
    assert!(send_all(&mut rt, &mut rx).is_empty());

    open_on(&mut rt, home.to_str().unwrap());
    assert!(shows(&rt, "Why sort?"));
}

/// Catches comments that are on screen before the app knows whose they are.
#[test]
fn comments_wait_for_the_session() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
    });
    let mut other = rt.state.server.clone();
    other.member_login = Some("somebody".into());
    apply(&mut rt, BackendEvent::ServerStatusChanged(other));
    assert!(!shows(&rt, "Why sort?") && rt.find("plus").is_none());
    assert!(send_all(&mut rt, &mut rx).is_empty());
    sign_in(&mut rt, MEMBER);
    assert!(shows(&rt, "Why sort?") && rt.find("plus").is_some());
}

/// Catches a removal that fails but still deletes comments, one that leaves them on disk, and one
/// that takes those of another connection with it.
#[test]
fn removing_a_connection_drops_only_the_comments_on_its_instance() {
    let origins = ["https://usine.example", "https://other.example"];
    let [gone, kept] = origins.map(|origin| SavedConnection::remote(origin.into(), None));
    let id = gone.id.clone();
    let updated = |connections: &[&SavedConnection]| BackendEvent::ConnectionsUpdated {
        connections: connections.iter().copied().cloned().collect(),
        active_connection_id: Some(id.clone()),
        running_connection_id: Some(id.clone()),
        keychain_status: KeychainStatus::Available,
    };
    let (mut rt, _) = build_scene_runtime("overview");
    apply(&mut rt, updated(&[&gone, &kept]));
    for origin in origins {
        files(&mut rt.state);
        rt.state.server.remote_origin = Some(origin.into());
        rt.state.server.url = Some(origin.into());
        rt.state.identify_author(Some(MEMBER));
        comment(&mut rt.state, (REDUCER, 115, 115), run_144(), origin);
    }
    let instances = |rt: &Runtime<AppState>| {
        let reviews = rt.state.diff_comments.saved().0;
        let instances = reviews.into_iter().map(|review| review.key.task.instance);
        instances.collect::<Vec<_>>()
    };
    let remove = |rt: &mut Runtime<AppState>| {
        rt.state
            .execute_connection_switch(PendingConnectionSwitch::RemoveConnection {
                id: id.clone(),
            });
    };
    remove(&mut rt);
    apply(&mut rt, updated(&[&gone, &kept]));
    assert_eq!(instances(&rt).len(), 2);
    remove(&mut rt);
    apply(&mut rt, updated(&[&kept]));
    assert_eq!(instances(&rt), [kept.instance().unwrap()]);
}

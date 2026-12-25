//! The **Merge** controls of a Task page when the server refuses the merge or the check fails.

use usine_rune_core::api::types::TaskItemView;

use super::*;

const HEAD: &str = "a91f4c82d1b20e31";
const NOTE: &str = "Could not check the pull request";

fn loaded(pull: u64, head: Option<&str>, method: Option<&str>, merge: Can) -> BackendEvent {
    BackendEvent::MergeCheckLoaded {
        repository: "acme/core".to_owned(),
        pull_number: pull,
        merge: PullRequestMergeCheckView {
            pull_request: pull,
            head: head.map(str::to_owned),
            method: method.map(str::to_owned),
            can: MergeCan { merge },
        },
    }
}

fn failed(repository: &str, pull: u64, error: &str) -> BackendEvent {
    BackendEvent::MergeCheckFailed {
        repository: repository.to_owned(),
        pull_number: pull,
        error: error.to_owned(),
    }
}

fn refused(code: &str, message: &str) -> Can {
    Can::refused(Message {
        code: code.to_owned(),
        data: json!({}),
        message: message.to_owned(),
    })
}

/// The answer to a member who can't merge in the project. The server leaves out the head and the
/// method.
fn denied(reason: &str) -> BackendEvent {
    loaded(188, None, None, refused("access.denied", reason))
}

/// Asserts that **Merge** is disabled with `reason`, and that pressing it submits nothing.
fn assert_merge_off(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    reason: &str,
) {
    let elements = rt.elements();
    let button = keyed(&elements, "task-merge-btn-188");
    assert_eq!(button.help.as_deref(), Some(reason));
    assert!(!button.focusable);

    drain_commands(rx);
    click_key(rt, "task-merge-btn-188");
    assert!(!confirming(rt));
    assert!(drain_commands(rx).is_empty());
}

/// Asserts that the note beside #`pull` says that its check failed with `error`.
fn assert_failed(rt: &Runtime<AppState>, pull: u64, error: &str) {
    let elements = rt.elements();
    let note = keyed(&elements, &format!("task-merge-note-{pull}"));
    assert_eq!(note.text.as_deref(), Some(NOTE));
    assert_eq!(note.help.as_deref(), Some(error));
}

/// #188 on the task page.
fn pull(rt: &mut Runtime<AppState>) -> &mut TaskItemView {
    let task = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut());
    let mut items = task.expect("task").items.iter_mut();
    items.find(|item| item.number == 188).expect("pull request")
}

fn confirming(rt: &Runtime<AppState>) -> bool {
    rt.find("task-merge-confirm-body").is_some()
}

/// The head that **Re-check merge eligibility** sends for #188.
fn recheck(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
) -> Option<String> {
    drain_commands(rx);
    click_key(rt, "task-recheck-merge-188");
    match drain_commands(rx).as_slice() {
        [
            AppCommand::CheckMerge {
                repository,
                pull_number: 188,
                head,
            },
        ] if repository == "acme/core" => head.clone(),
        sent => panic!("expected one check of #188, got: {sent:?}"),
    }
}

/// Catches a **Merge** button that disappears for a member who can't maintain the project, or that
/// gives another reason than the server's, and a header that offers this member a move.
#[test]
fn a_member_without_permission_sees_merge_disabled_with_the_reason() {
    let (mut rt, mut rx) = build_task_runtime();
    rt.state.session_loaded = true;
    rt.state.session_permissions = vec![usine_rune_core::api::types::PermissionGrant {
        permission: "read".to_owned(),
        scope: usine_rune_core::api::types::PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    let reason = "You need the maintain permission on core to call operator.mergePullRequest.";
    apply_event(&mut rt, denied(reason));

    assert!(rt.find("task-move-to-btn").is_none());
    assert_merge_off(&mut rt, &mut rx, reason);
}

/// Catches a failed check that leaves the answer of an earlier one on the button, a retry that
/// checks another head, and an error that stays after a check succeeds.
#[test]
fn a_failed_merge_check_shows_the_error_and_a_retry() {
    let (mut rt, mut rx) = build_task_runtime();
    let recorded = "c0ffee1234567890";
    let meta = pull(&mut rt).pull_request.as_mut();
    meta.expect("recorded head").head = recorded.to_owned();
    let error = "HTTP 503: GitHub is unavailable";
    apply_event(&mut rt, failed("acme/core", 188, error));
    assert_failed(&rt, 188, error);
    assert_merge_off(&mut rt, &mut rx, NOTE);
    assert_eq!(recheck(&mut rt, &mut rx).as_deref(), Some(recorded));

    let refusal = "A check on the head failed.";
    let can = refused("merge.checks_failed", refusal);
    apply_event(&mut rt, loaded(188, Some(HEAD), Some("squash"), can));
    let elements = rt.elements();
    let note = keyed(&elements, "task-merge-note-188");
    assert_eq!(note.text.as_deref(), Some(refusal));
}

/// Catches a failure that changes a pull request with the same number in another repository, closes
/// the confirmation of another pull request or shows its error there, and a success that clears the
/// errors of the others.
#[test]
fn a_failed_merge_check_only_affects_its_own_pull_request() {
    let (mut rt, _rx) = build_task_runtime();
    let mut second = pull(&mut rt).clone();
    second.number = 189;
    second.item_key = "acme/core#189".to_owned();
    let task = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut());
    task.expect("task").items.push(second);
    let allowed = |pull| loaded(pull, Some(HEAD), Some("squash"), Can::allowed());
    apply_event(&mut rt, allowed(189));
    click_key(&mut rt, "task-merge-btn-188");
    assert!(confirming(&rt));

    apply_event(&mut rt, failed("other/core", 188, "Another repository"));
    assert!(confirming(&rt));
    assert!(rt.find("task-merge-note-188").is_none());

    apply_event(&mut rt, failed("acme/core", 189, "Second failed"));
    assert!(confirming(&rt));
    assert!(rt.find("task-merge-note-188").is_none());
    assert_failed(&rt, 189, "Second failed");

    apply_event(&mut rt, failed("acme/core", 188, "First failed"));
    assert!(!confirming(&rt));
    assert_failed(&rt, 188, "First failed");
    assert_failed(&rt, 189, "Second failed");

    apply_event(&mut rt, allowed(189));
    assert!(rt.find("task-merge-note-189").is_none());
    assert_failed(&rt, 188, "First failed");
}

/// Catches a pull request without a recorded head that hides why the server refused the merge or
/// why the check failed, and one that can merge at a head that the page doesn't show.
#[test]
fn a_pull_request_without_a_recorded_head_shows_the_latest_answer_and_cannot_merge() {
    let (mut rt, mut rx) = build_task_runtime();
    pull(&mut rt).pull_request = None;

    apply_event(&mut rt, denied("Need maintain."));
    assert_merge_off(&mut rt, &mut rx, "Need maintain.");

    let error = "HTTP 503: GitHub is unavailable";
    apply_event(&mut rt, failed("acme/core", 188, error));
    assert_failed(&rt, 188, error);
    assert_merge_off(&mut rt, &mut rx, NOTE);
    assert_eq!(recheck(&mut rt, &mut rx), None);

    let allowed = loaded(188, Some(HEAD), Some("squash"), Can::allowed());
    apply_event(&mut rt, allowed);
    assert_merge_off(&mut rt, &mut rx, "Head not recorded yet");
}

/// Catches a **Merge** button that submits a merge though the repository allows no merge method.
#[test]
fn a_check_without_a_merge_method_disables_merge() {
    let (mut rt, mut rx) = build_task_runtime();
    apply_event(&mut rt, loaded(188, Some(HEAD), None, Can::allowed()));
    assert_merge_off(&mut rt, &mut rx, "No merge method allowed");
}

/// Catches a dialog that stays open, and accepts **Confirm merge**, when a new check at the same
/// head refuses the merge or changes how it merges.
#[test]
fn a_check_that_changes_the_confirmed_merge_closes_the_confirmation() {
    let refusal = "A check on the head failed.";
    let can = refused("merge.checks_failed", refusal);
    for (method, can, message) in [
        (Some("squash"), can, refusal),
        (None, Can::allowed(), "No merge method allowed"),
        (
            Some("rebase"),
            Can::allowed(),
            "Merge method changed to rebase while you confirmed",
        ),
    ] {
        let (mut rt, mut rx) = build_task_runtime();
        click_key(&mut rt, "task-merge-btn-188");
        assert!(confirming(&rt));
        apply_event(&mut rt, loaded(188, Some(HEAD), method, can));
        assert!(!confirming(&rt), "{message}");
        assert!(rt.find("task-merge-confirm-btn").is_none(), "{message}");
        assert!(rt.find("task-merge-error-banner").is_some(), "{message}");
        assert!(collect_text(&rt).iter().any(|text| text == message));

        drain_commands(&mut rx);
        click_key(&mut rt, "task-merge-btn-188");
        assert_eq!(confirming(&rt), method == Some("rebase"), "{message}");
        assert!(drain_commands(&mut rx).is_empty(), "{message}");
    }
}

/// Catches a check with the same answer that closes the dialog under the operator.
#[test]
fn a_check_with_the_same_answer_keeps_the_confirmation() {
    let (mut rt, _rx) = build_task_runtime();
    click_key(&mut rt, "task-merge-btn-188");
    let allowed = loaded(188, Some(HEAD), Some("squash"), Can::allowed());
    apply_event(&mut rt, allowed);
    assert!(confirming(&rt));
}

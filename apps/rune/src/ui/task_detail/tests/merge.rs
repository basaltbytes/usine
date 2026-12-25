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

/// Refreshes the open task page, which records `head` for #188. The refresh carries no merge check.
fn refresh(rt: &mut Runtime<AppState>, head: &str) {
    let page = rt.state.active_task.as_ref().expect("page");
    let key = page.key.clone();
    let mut task = page.task.clone().expect("task");
    let pull = task.items.iter_mut().find(|item| item.number == 188);
    let meta = pull.and_then(|item| item.pull_request.as_mut());
    meta.expect("recorded head").head = head.to_owned();
    let event = BackendEvent::TaskLoaded {
        etag: None,
        key,
        task,
        item: None,
        merge: None,
    };
    apply_event(rt, event);
}

/// Adds #189 to the task page, with an allowed check at `head`.
fn add_second_pull(rt: &mut Runtime<AppState>, head: &str) {
    let mut second = pull(rt).clone();
    second.number = 189;
    second.item_key = "acme/core#189".to_owned();
    let meta = second.pull_request.as_mut();
    meta.expect("recorded head").head = head.to_owned();
    let task = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut());
    task.expect("task").items.push(second);
    apply_event(rt, loaded(189, Some(head), Some("squash"), Can::allowed()));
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
/// checks another head or hides the error before it has an answer, and an error that stays after a
/// check succeeds.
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
    assert_failed(&rt, 188, error);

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
    add_second_pull(&mut rt, HEAD);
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

    let allowed = loaded(189, Some(HEAD), Some("squash"), Can::allowed());
    apply_event(&mut rt, allowed);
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

    let refusal = "A check on the head failed.";
    let can = refused("merge.checks_failed", refusal);
    apply_event(&mut rt, loaded(188, Some(HEAD), Some("squash"), can));
    assert_merge_off(&mut rt, &mut rx, refusal);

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

/// Catches a check with the same answer that closes the dialog under the operator, and a dialog that
/// names or sends another method than the checked one.
#[test]
fn a_check_with_the_same_answer_keeps_the_confirmation_and_its_method() {
    for (method, phrase) in [
        ("squash", "squashed into one commit (squash)."),
        ("rebase", "rebased onto the base branch (rebase)."),
    ] {
        let (mut rt, mut rx) = build_task_runtime();
        let allowed = || loaded(188, Some(HEAD), Some(method), Can::allowed());
        apply_event(&mut rt, allowed());
        click_key(&mut rt, "task-merge-btn-188");
        for _ in 0..2 {
            assert!(confirming(&rt), "{method}");
            let texts = collect_text(&rt);
            assert!(texts.iter().any(|text| text.ends_with(phrase)), "{texts:?}");
            assert!(texts.iter().any(|text| text == method), "{texts:?}");
            apply_event(&mut rt, allowed());
        }

        drain_commands(&mut rx);
        click_key(&mut rt, "task-merge-confirm-btn");
        let sent = drain_commands(&mut rx);
        assert!(
            matches!(sent.as_slice(), [AppCommand::MergePull { method: sent, .. }] if sent == method),
            "{sent:?}"
        );
    }
}

/// Catches a refresh of the same head that closes the dialog, and one of a new head that keeps it
/// open or that offers **Merge** at the old head until the server checks the new one.
#[test]
fn a_new_head_closes_the_confirmation_and_disables_merge_until_its_check() {
    let (mut rt, mut rx) = build_task_runtime();
    click_key(&mut rt, "task-merge-btn-188");
    refresh(&mut rt, HEAD);
    assert!(confirming(&rt));

    let new_head = "c0ffee1234567890";
    refresh(&mut rt, new_head);
    assert!(!confirming(&rt));
    let moved = "Head moved to c0ffee1 while you confirmed";
    assert!(collect_text(&rt).iter().any(|text| text == moved));

    let checking = "Checking pull request merge eligibility";
    assert_merge_off(&mut rt, &mut rx, checking);
    let late = loaded(188, Some(HEAD), Some("squash"), Can::allowed());
    apply_event(&mut rt, late);
    assert_merge_off(&mut rt, &mut rx, checking);

    let current = loaded(188, Some(new_head), Some("rebase"), Can::allowed());
    apply_event(&mut rt, current);
    click_key(&mut rt, "task-merge-btn-188");
    drain_commands(&mut rx);
    click_key(&mut rt, "task-merge-confirm-btn");
    let sent = drain_commands(&mut rx);
    assert!(
        matches!(sent.as_slice(), [AppCommand::MergePull { pull_number: 188, head, method, .. }]
            if head == new_head && method == "rebase"),
        "{sent:?}"
    );
}

/// Catches an open dialog whose title changes under the operator when the task refreshes.
#[test]
fn a_new_title_does_not_change_the_open_confirmation() {
    let (mut rt, _rx) = build_task_runtime();
    pull(&mut rt).title = "Read title".to_owned();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    click_key(&mut rt, "task-merge-btn-188");

    pull(&mut rt).title = "New title".to_owned();
    refresh(&mut rt, HEAD);
    assert!(confirming(&rt));
    let texts = collect_text(&rt);
    let named = |title: &str| texts.iter().any(|text| text.starts_with(title));
    assert!(named("#188 Read title — "), "{texts:?}");
    assert!(!named("#188 New title — "), "{texts:?}");
}

/// Catches a dialog or a merge of another pull request than the pressed one, and a second merge that
/// starts while the server still makes the first.
#[test]
fn a_merge_acts_on_its_own_pull_request_and_blocks_the_others_until_it_ends() {
    let (mut rt, mut rx) = build_task_runtime();
    let second_head = "c0ffee1234567890";
    add_second_pull(&mut rt, second_head);

    for (number, head, other) in [(189, second_head, 188), (188, HEAD, 189)] {
        click_key(&mut rt, &format!("task-merge-btn-{number}"));
        let texts = collect_text(&rt);
        let body = format!("#{number} ");
        assert!(
            texts.iter().any(|text| text.starts_with(&body)),
            "{texts:?}"
        );
        assert!(texts.iter().any(|text| text == &head[..7]), "{texts:?}");

        drain_commands(&mut rx);
        click_key(&mut rt, "task-merge-confirm-btn");
        let sent = drain_commands(&mut rx);
        assert!(
            matches!(sent.as_slice(), [AppCommand::MergePull { repository, pull_number, head: sent, .. }]
                if repository == "acme/core" && *pull_number == number && sent == head),
            "{sent:?}"
        );

        click_key(&mut rt, &format!("task-merge-btn-{other}"));
        assert!(!confirming(&rt), "#{other}");
        assert!(drain_commands(&mut rx).is_empty(), "#{other}");

        let finished = BackendEvent::MergePullFinished {
            repository: "acme/core".to_owned(),
            pull_number: number,
            error: Some("GitHub refused the merge".to_owned()),
        };
        apply_event(&mut rt, finished);
    }
}

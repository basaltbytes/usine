//! Who can receive a comment, and who receives the next one.

use super::*;

/// Catches a message to a run that can't read it: one that waits, one whose last attempt ended,
/// one that hasn't started, or one that the member can't steer.
#[test]
fn a_run_receives_comments_only_while_its_last_attempt_works() {
    let refuses: [fn(&mut RunSummaryView); 4] = [
        |run| run.state = RunStateView::from("Waiting"),
        |run| {
            let ended = sample_run_summary("run-1", "core/implement", "Failed");
            run.attempts[0]
                .outcome
                .clone_from(&ended.attempts[0].outcome);
        },
        |run| run.attempts.clear(),
        |run| run.can.intervene = Can::denied(),
    ];
    for refuse in refuses {
        let (mut rt, _) = page(|_| ());
        assert_eq!(rt.state.diff_destinations(), [supervisor(), run_144()]);
        let run = &mut task(&mut rt.state).runs[0];
        run.can.intervene = Can::allowed();
        refuse(run);
        assert_eq!(rt.state.diff_destinations(), [supervisor()]);
    }
}

/// Catches guidance for the first attempt of a run, which nobody reads any more.
#[test]
fn a_run_with_two_attempts_gets_comments_on_the_last() {
    let (mut rt, mut rx) = page(|s| {
        let attempts = &mut task(s).runs[0].attempts;
        let mut second = attempts[0].clone();
        second.id = "att-run-144-2".into();
        attempts.push(second);
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
    });
    click(&mut rt, "review-send");
    let commands = sent(&mut rx);
    assert!(
        matches!(&commands[..], [AppCommand::Intervene { attempt_id, .. }] if attempt_id == "att-run-144-2"),
        "{commands:?}"
    );
}

/// Catches a comment for the supervisor by a member who can't post in the project, or while the
/// supervisor isn't ready.
#[test]
fn the_supervisor_needs_a_member_who_can_post_and_to_be_ready() {
    let (mut rt, _) = page(|_| ());
    let status = rt.state.conversation_status.take();
    assert_eq!(rt.state.diff_destinations(), [run_144()]);
    rt.state.conversation_status = status;
    assert_eq!(rt.state.diff_destinations(), [supervisor(), run_144()]);
    let Some(FactoryOverview::Ready { projects, .. }) = &mut rt.state.overview else {
        panic!("the scene has an overview")
    };
    projects[0].can.as_mut().unwrap().converse = Can::denied();
    let project = rt.state.projects.get_mut("core").unwrap();
    project.can.as_mut().unwrap().converse = Can::denied();
    assert_eq!(rt.state.diff_destinations(), [run_144()]);
}

/// Catches a box that starts with the newest run of the task, or with one that changed another
/// pull request, instead of the newest one that changed these lines.
#[test]
fn a_box_starts_with_the_newest_run_that_changed_the_pull_request() {
    let (mut rt, _) = page(|s| {
        let view = task(s);
        let change = view.attempt_changes[0].clone();
        for (id, minute, pull) in [("run-145", 20, 188), ("run-146", 30, 189)] {
            let mut run = sample_run_summary(id, "core/fix-review", "Running");
            run.opened_at = format!("2026-12-08T21:{minute}:00Z");
            view.runs.push(run);
            let mut change = change.clone();
            change.pull_request = pull;
            change.run_id = id.into();
            view.attempt_changes.push(change);
        }
        let mut older = change;
        older.run_id = "run-144".into();
        view.attempt_changes.push(older);
    });
    let starts_with = |rt: &Runtime<AppState>, run: &str| {
        let destination = rt.state.default_destination();
        matches!(destination, Some(Destination::Run { id, .. }) if id == run)
    };
    assert!(starts_with(&rt, "run-145"));
    add_neighbour(&mut rt);
    switch_to(&mut rt, 189);
    assert!(starts_with(&rt, "run-146"));
}

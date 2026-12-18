use super::*;

#[test]
fn new_issue_dialog_gates_creation_and_preserves_the_draft_after_failure() {
    use rune::{Key, KeyEvent};
    use usine_rune_core::api::types::{Can, CreatedIssue, ProjectCan};

    let (mut rt, mut rx) = build_board_runtime();
    assert!(rt.find("board-new-issue").is_none());
    let project = rt.state.projects.get_mut("core").expect("core project");
    project.repositories.push("acme/web".into());
    project.can = Some(ProjectCan {
        create_issue: Can::allowed(),
        ..ProjectCan::default()
    });
    project.board.lanes.push(BoardLaneView::ReadOnlyBoardLane {
        id: "archive".into(),
        name: "Archive".into(),
        sources: Vec::new(),
        origin: "proposed".into(),
        items: Vec::new(),
        total_items: None,
    });
    rt.invalidate();
    rt.frame(0.1);
    click_key(&mut rt, "board-new-issue");
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "No lane (no labels)")
    );
    click_key(&mut rt, "issue-publish");
    assert!(
        !drain_commands(&mut rx)
            .iter()
            .any(|cmd| matches!(cmd, AppCommand::CreateIssue { .. }))
    );

    click_key(&mut rt, "issue-title");
    rt.key(KeyEvent::from(Key::Text("Keyboard focus".into())));
    click_key(&mut rt, "issue-body");
    rt.key(KeyEvent::from(Key::Text("Tab\nShift+Tab".into())));
    click_key(&mut rt, "issue-repository-trigger");
    click_key(&mut rt, "issue-repository-option-acme/web");
    click_key(&mut rt, "issue-lane-trigger");
    assert!(rt.find("issue-lane-option-archive").is_none());
    click_key(&mut rt, "issue-lane-option-ready");
    click_key(&mut rt, "issue-publish");
    click_key(&mut rt, "issue-publish");
    let commands = drain_commands(&mut rx);
    let mut drafts = commands.iter().filter_map(|cmd| match cmd {
        AppCommand::CreateIssue { project, draft } if project == "core" => Some(draft),
        _ => None,
    });
    let draft = drafts.next().expect("publish issue");
    assert_eq!(draft.repository, "acme/web");
    assert_eq!(draft.title, "Keyboard focus");
    assert_eq!(draft.body, "Tab\nShift+Tab");
    assert_eq!(draft.to_lane.as_deref(), Some("ready"));
    assert!(drafts.next().is_none());

    apply_event(
        &mut rt,
        BackendEvent::IssueCreated {
            project: "other".into(),
            result: Ok(CreatedIssue {
                repository: "acme/other".into(),
                number: 17,
                url: "https://github.com/acme/other/issues/17".into(),
            }),
        },
    );
    assert!(rt.find("issue-title").is_some());
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "Creating issue…")
    );

    apply_event(
        &mut rt,
        BackendEvent::IssueCreated {
            project: "core".into(),
            result: Err("GitHub refused the issue".into()),
        },
    );
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "GitHub refused the issue")
    );
    click_key(&mut rt, "issue-publish");
    assert!(drain_commands(&mut rx).iter().any(|cmd| matches!(cmd,
        AppCommand::CreateIssue { draft: retry, .. } if retry.title == draft.title && retry.body == draft.body
    )));
    apply_event(
        &mut rt,
        BackendEvent::IssueCreated {
            project: "core".into(),
            result: Ok(CreatedIssue {
                repository: "acme/web".into(),
                number: 42,
                url: "https://github.com/acme/web/issues/42".into(),
            }),
        },
    );
    assert!(rt.find("issue-title").is_none());
}

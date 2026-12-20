use super::*;
use usine_rune_core::api::types::BoardProjectionError;

#[test]
fn uncarded_runs_banners_multi_repo_and_label_overflow_render_and_open_drawer() {
    let (mut rt, _rx) = build_board_runtime();

    if let Some(proj) = rt.state.projects.get_mut("core") {
        proj.status = "needs-you".to_owned();
        proj.labels = Some(vec![usine_rune_core::api::types::LabelView {
            name: "storage".into(),
            color: None,
            description: Some("Storage subsystem".into()),
        }]);
        proj.repositories = vec!["acme/core".to_owned(), "acme/sdk".to_owned()];
        proj.board.failures.push(BoardProjectionError {
            repository: "acme/core".to_owned(),
            item_key: "acme/core#999".to_owned(),
            message: "Corrupt stored payload for #999".to_owned(),
        });
        proj.board.lanes.push(BoardLaneView::ReadOnlyBoardLane {
            id: "proposed-triage".to_owned(),
            name: "Proposed".to_owned(),
            sources: Vec::new(),
            origin: "proposed".to_owned(),
            items: Vec::new(),
            total_items: None,
        });
        if let Some(BoardLaneView::WritableBoardLane { items, .. }) =
            proj.board.lanes.iter_mut().find(|l| l.id() == "ready")
            && let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#148")
        {
            t.title = "An unusually long board title that needs several lines to show the full description".into();
            // Lane label "ready" subtracted -> 4 remaining -> 3 shown + "+1" chip.
            t.labels = vec![
                "ready".to_owned(),
                "storage".to_owned(),
                "perf".to_owned(),
                "sqlite".to_owned(),
                "extra".to_owned(),
            ];
            t.conflicting = true;
        }
        proj.runs = Some(vec![
            make_run("run-142", "acme/core#142", "core/implement", "Running"),
            make_run(
                "run-sched-1",
                "schedule:core/nightly-audit:2026-12-08",
                "core/nightly-audit",
                "Succeeded",
            ),
        ]);
    }

    rt.invalidate();
    rt.frame(1.0 / 60.0);

    assert!(rt.find("board-needs-attention-badge").is_some());
    assert!(rt.find("board-proposed-hint").is_some());
    assert!(rt.find("board-projection-failures").is_some());
    assert!(rt.find("card-repo-acme/core#148").is_some());
    for help in [
        "Storage subsystem",
        "acme/core",
        "An unusually long board title that needs several lines to show the full description",
    ] {
        assert!(
            rt.elements()
                .iter()
                .any(|el| el.help.as_deref() == Some(help)),
            "Missing {help}"
        );
    }
    assert!(rt.find("board-uncarded-runs").is_some());
    assert!(
        rt.find("uncarded-run-row-run-142").is_none(),
        "carded item run must not appear in UncardedRuns"
    );
    assert!(rt.find("uncarded-run-row-run-sched-1").is_some());

    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "1 item not shown on the board"));
    assert!(texts.iter().any(|t| t == "+1"));
    assert!(texts.iter().any(|t| t == "Conflicts with base"));
    assert!(texts.iter().any(|t| t == "Runs without a card"));
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.path.contains("board-uncarded-runs") && e.text.as_deref() == Some("1"))
    );

    rt.update(|_, tx| tx.scroll_to_bottom_instant("board-scroll-y"));
    click_key(&mut rt, "uncarded-open-run-run-sched-1");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-sched-1"),
        "clicking an uncarded run row/button must open RunDrawer"
    );
}

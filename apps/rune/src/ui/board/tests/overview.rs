use super::*;
use usine_rune_core::api::types::{BoardProjectionError, UncardedRunView};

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
        proj.uncarded_runs = Some(vec![UncardedRunView {
            run_id: "run-sched-1".to_owned(),
            item: None,
            issues: Vec::new(),
        }]);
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
    assert!(
        texts.iter().any(|t| t == "None") && !texts.iter().any(|t| t.contains("schedule:core")),
        "a run whose source names no item must not show the raw item key"
    );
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

/// Catches a panel that shows the item key, or that gives no way to the issue that a run opened.
#[test]
fn a_run_without_a_card_shows_its_item_by_name_and_links_to_the_issue_it_opened() {
    let (mut rt, _rx) = build_scene("board-opened-by-run", (1360.0, 860.0));

    let texts = collect_visible_text(&rt);
    let shows = |words: &str| texts.iter().any(|text| text.contains(words));
    assert!(shows("CORE-M Error: write conflict"));
    assert!(shows("CORE-N Error: request timed out"));
    assert!(!shows("sentry.issue:"), "the item key must stay hidden");

    rt.update(|_, tx| tx.scroll_to_bottom_instant("board-scroll-y"));
    assert!(rt.find("uncarded-issue-triage-quiet-162").is_none());
    click_key(&mut rt, "uncarded-issue-triage-opened-162");
    assert!(
        matches!(&rt.state.route, Route::TaskDetail { number: 162, .. }),
        "the link must open the task, not the run of its row; got {:?}",
        rt.state.route
    );
    assert!(rt.state.run_drawer.is_none());
}

/// Catches links that cross the state badge, push it out of the card, or leave no room for the
/// item's name.
#[test]
fn the_links_of_a_run_that_opened_many_issues_stay_clear_of_its_state() {
    let (mut rt, _rx) = build_scene("board-opened-by-run", (1360.0, 960.0));
    let project = rt.state.projects.get_mut("core").expect("the project");
    let uncarded = project.uncarded_runs.as_mut().expect("the uncarded runs");
    let issue = uncarded[0].issues[0].clone();
    uncarded[0].issues = (162..170)
        .map(|number| BoardItemLink {
            item_key: format!("acme/core#{number}"),
            number,
            ..issue.clone()
        })
        .collect();
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let elements = rt.elements();
    let in_row = |words: &str| {
        elements
            .iter()
            .find(|el| {
                el.path.contains("uncarded-run-row-triage-opened")
                    && el.text.as_deref() == Some(words)
            })
            .unwrap_or_else(|| panic!("the row shows no {words}"))
            .rect
    };
    let state = in_row("Succeeded");
    let name = in_row("CORE-M Error: write conflict");
    assert!(name[2] > 150.0, "the name needs room: {name:?}");
    let card = crate::ui::tests_design::keyed(&elements, "board-uncarded-runs").rect;
    assert!(
        state[0] + state[2] <= card[0] + card[2],
        "the state at {state:?} is outside the card at {card:?}"
    );
    for number in 162..170 {
        let key = format!("uncarded-issue-triage-opened-{number}");
        let link = crate::ui::tests_design::keyed(&elements, &key).rect;
        assert!(
            link[0] + link[2] <= state[0],
            "#{number} at {link:?} crosses the state at {state:?}"
        );
    }
}

/// Changes the card of #162, which another run opened, then opens its menu. Returns the keys of the
/// run's failure and actions that the card and the menu show.
fn offered_on_opened_issue(
    rt: &mut Runtime<AppState>,
    change: impl FnOnce(&mut BoardTaskView),
) -> Vec<&'static str> {
    let project = rt.state.projects.get_mut("core").expect("the project");
    let mut cards = project
        .board
        .lanes
        .iter_mut()
        .filter_map(|lane| match lane {
            BoardLaneView::WritableBoardLane { items, .. } => {
                items.iter_mut().find(|card| card.number == 162)
            }
            _ => None,
        });
    change(cards.next().expect("the opened issue"));
    rt.state.row_menu = None;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    click_key(rt, "card-menu-btn-acme/core#162");
    assert!(rt.find("copy-number").is_some());
    let mut keys = vec![
        "card-failure-note-acme/core#162",
        "card-retry-btn-triage-opened",
        "card-retry-btn-run-162",
        "retry",
        "cancel-run",
        "run-again",
        "open-run",
    ];
    keys.retain(|key| rt.find(key).is_some());
    keys
}

/// Returns a run whose attempt failed if `state` is `Failed`.
fn run_in(state: &str, id: &str, item_key: &str, loop_name: &str) -> RunSummaryView {
    let mut run = make_run(id, item_key, loop_name, state);
    run.attempts[0].outcome = (state == "Failed").then(|| AttemptOutcomeView::Failed {
        failure: FailureView::AgentFailure {
            message: "CI failed".to_owned(),
        },
        report: None,
        outcome: None,
    });
    run
}

/// Catches a card that retries or cancels the run on another item that opened its issue. A retry can
/// open a second issue.
#[test]
fn a_card_offers_no_action_on_the_run_that_opened_its_issue() {
    let (mut rt, _rx) = build_scene("board-opened-by-run", (1440.0, 900.0));
    let mut offered = |state: &str| {
        offered_on_opened_issue(&mut rt, |card| {
            let opener = card.run.as_ref().expect("the opening run");
            card.run = Some(run_in(state, &opener.id, &opener.item_key, "core/triage"));
        })
    };

    assert!(offered("Failed").is_empty());
    assert_eq!(offered("Running"), ["open-run"]);
    assert!(offered("Succeeded").is_empty());
}

/// Catches a card that hides every failure of an issue that a run opened, or that keeps a failure
/// after the issue closes.
#[test]
fn a_card_shows_the_failure_of_an_opened_issues_own_run_until_the_issue_closes() {
    let (mut rt, _rx) = build_scene("board-opened-by-run", (1440.0, 900.0));
    let mut offered = |state: &str| {
        offered_on_opened_issue(&mut rt, |card| {
            assert_eq!(card.openings[0].run_id, "triage-opened");
            card.run = Some(run_in(
                "Failed",
                "run-162",
                "acme/core#162",
                "core/implement",
            ));
            card.run_count = 2;
            card.state = state.to_owned();
            card.items[0].state = state.to_owned();
        })
    };

    assert_eq!(
        offered("issue-open"),
        [
            "card-failure-note-acme/core#162",
            "card-retry-btn-run-162",
            "retry",
            "open-run",
        ]
    );
    assert!(offered("issue-closed").is_empty());
}

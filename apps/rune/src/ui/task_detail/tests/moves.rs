//! **Move to** in the header of a task, until the reads of the server show the move.

use usine_rune_core::api::types::BoardLaneView;

use super::*;

/// How a label is written, from its name in lowercase.
type Spelling = fn(&str) -> String;

/// The answer to a read of task 142 in the lane `to`, which has a label of the same name. The task
/// has it as `spelled`.
fn task_read(rt: &Runtime<AppState>, to: &str, spelled: Spelling) -> BackendEvent {
    let page = rt.state.active_task.as_ref().expect("the page");
    let mut task = page.task.clone().expect("the task");
    let lanes = &rt.state.projects["core"].board.lanes;
    let lane = lanes.iter().find(|lane| lane.id() == to).expect("the lane");
    task.lane.id = lane.id().to_owned();
    task.lane.name = lane.name().to_owned();
    let mut items = task.items.iter_mut();
    let item = items.find(|item| item.number == 142).expect("the item");
    item.labels = vec![spelled(to)];
    BackendEvent::TaskLoaded {
        key: page_key(142),
        task,
        item: None,
        merge: None,
        etag: None,
    }
}

/// Moves the task on screen to `to` from its header.
fn move_to(rt: &mut Runtime<AppState>, rx: &mut mpsc::UnboundedReceiver<AppCommand>, to: &str) {
    drain_commands(rx);
    click_key(rt, "task-move-to-btn");
    click_key(rt, &format!("task-move-lane-{to}"));
    let sent = drain_commands(rx).into_iter();
    let moves: Vec<_> = sent
        .filter_map(|command| match command {
            AppCommand::MoveItemLane {
                item_key, to_lane, ..
            } => Some((item_key, to_lane)),
            _ => None,
        })
        .collect();
    assert_eq!(moves, [("acme/core#142".to_owned(), to.to_owned())]);
}

/// Catches a task that never moves again after it moved from its page to the lane in which both
/// reads of the project already had it, or because GitHub and the project write the labels of the
/// lanes in different cases, and one that unlocks before the server has saved the move or a read of
/// the task shows it.
#[test]
fn a_task_moves_from_its_page_again_after_a_read_of_it_shows_the_first_move() {
    let offers_move = |rt: &Runtime<AppState>| rt.find("task-move-to-btn").is_some();
    let spellings: [(&str, Spelling, Spelling); 3] = [
        ("same case", str::to_owned, str::to_owned),
        ("uppercase on GitHub", str::to_uppercase, str::to_owned),
        ("uppercase in the project", str::to_owned, str::to_uppercase),
    ];
    for ((spelling, on_github, in_project), read_before_answer) in spellings
        .into_iter()
        .flat_map(|spelling| [(spelling, false), (spelling, true)])
    {
        let case = format!("{spelling}, read first: {read_before_answer}");
        let (mut rt, mut rx) = build_task_runtime();
        let mut project = rt.state.projects["core"].clone();
        for lane in &mut project.board.lanes {
            if let BoardLaneView::WritableBoardLane { labels, .. } = lane {
                *labels = labels.iter().map(|label| in_project(label)).collect();
            }
        }
        let mut lanes = project.board.lanes.iter();
        let working = lanes.find(|lane| lane.id() == "working").expect("Working");
        assert!(working.items().iter().any(|card| card.number == 142));
        let ready = task_read(&rt, "ready", on_github);
        let moved = task_read(&rt, "working", on_github);
        let finished = BackendEvent::BoardMoveFinished {
            project: "core".to_owned(),
            item_key: "acme/core#142".to_owned(),
            error: None,
        };
        let same_board = BackendEvent::ProjectLoaded(project.clone());
        let same_full = BackendEvent::ProjectFullLoaded(project);
        for event in [&same_board, &same_full, &ready] {
            apply_event(&mut rt, event.clone());
        }
        move_to(&mut rt, &mut rx, "working");

        let (locked, last) = if read_before_answer {
            (vec![ready, moved, same_board, same_full], finished)
        } else {
            (vec![finished, ready, same_board, same_full], moved)
        };
        for event in locked {
            apply_event(&mut rt, event);
            assert!(!offers_move(&rt), "{case}");
        }
        apply_event(&mut rt, last);
        assert!(offers_move(&rt), "{case}");
        move_to(&mut rt, &mut rx, "ready");
    }
}

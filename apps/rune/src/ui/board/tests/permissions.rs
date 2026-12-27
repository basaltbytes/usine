use usine_rune_core::api::types::{BoardTaskCan, Can, FactoryOverview, Message};

use super::*;

const REASON: &str = "You need the operate permission on core to call operator.moveProjectItem.";

/// Refuses the move of #148 and allows that of the other cards.
fn refuse_move(rt: &mut Runtime<AppState>) {
    let project = rt.state.projects.get_mut("core").expect("project");
    for lane in &mut project.board.lanes {
        let (BoardLaneView::WritableBoardLane { items, .. }
        | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
        for card in items {
            let refused = card.number == 148;
            let move_lane = if refused {
                Can::refused(Message {
                    code: "access.denied".to_owned(),
                    message: REASON.to_owned(),
                    ..Message::default()
                })
            } else {
                Can::allowed()
            };
            card.can = Some(BoardTaskCan { move_lane });
        }
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
}

/// Drags the card `number` over the lane `to`, drops it, and returns whether the drag started.
fn drag(rt: &mut Runtime<AppState>, number: u64, to: &str) -> bool {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let card = format!("board-card-acme/core#{number}");
    let (x, y) = rt.find(&card).expect("card");
    let [lane_x, lane_y, w, _] = rt.state.board_ui.lane_rects[to];
    let (to_x, to_y) = (lane_x + w * 0.5, lane_y + 120.0);
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_move(to_x, to_y);
    rt.frame(1.0 / 60.0);
    let started = rt.find("board-drag-overlay").is_some();
    rt.pointer_up(to_x, to_y);
    rt.frame(1.0 / 60.0);
    started
}

fn moves(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> usize {
    let sent = drain_commands(rx);
    sent.iter()
        .filter(|command| matches!(command, AppCommand::MoveItemLane { .. }))
        .count()
}

/// Catches a card that a read-only member can drag to another lane, where the server then refuses
/// the move, and a refusal that also stops the cards that the member can move.
#[test]
fn a_card_whose_move_is_refused_does_not_start_a_drag() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    assert!(!drag(&mut rt, 148, "working"));
    assert_eq!(moves(&mut rx), 0);
    assert!(rt.state.board_ui.moves.is_empty());

    assert!(drag(&mut rt, 142, "ready"));
    assert_eq!(moves(&mut rx), 1);
}

/// Opens the menu of the card `number`, and returns whether it has **Move to**.
fn menu_offers_move(rt: &mut Runtime<AppState>, number: u64) -> bool {
    click_key(rt, &format!("card-menu-btn-acme/core#{number}"));
    let menu = format!("task-menu-acme/core#{number}-menu");
    assert!(rt.find(&menu).is_some());
    let offered = rt.find("move-to").is_some();
    rt.state.row_menu = None;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    offered
}

/// Catches a card menu that has **Move to** for a member who can't move the card.
#[test]
fn the_menu_of_a_card_whose_move_is_refused_has_no_move_to() {
    let (mut rt, _rx) = build_board_runtime();
    refuse_move(&mut rt);
    assert!(!menu_offers_move(&mut rt, 148));
    assert!(menu_offers_move(&mut rt, 142));
}

/// Catches a menu that refuses every card that has a `can.move`, though the server allows it.
#[test]
fn the_menu_of_a_card_whose_move_is_allowed_moves_it() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    click_key(&mut rt, "card-menu-btn-acme/core#142");
    click_key(&mut rt, "move-to");
    drain_commands(&mut rx);
    click_key(&mut rt, "move-lane-ready");
    let sent = drain_commands(&mut rx);
    // The pointer is then over the card under the menu, which loads its task.
    let mut writes = sent
        .iter()
        .filter(|command| !matches!(command, AppCommand::HoverDetail { .. }));
    assert!(
        matches!(writes.next(), Some(AppCommand::MoveItemLane { item_key, to_lane, .. })
            if item_key == "acme/core#142" && to_lane == "ready"),
        "{sent:?}"
    );
    assert!(writes.next().is_none(), "{sent:?}");
}

/// Catches a card that the member can move while the server still saves another move, a moved card
/// that can move again before the board syncs, and a finished write that keeps the others blocked.
#[test]
fn the_pointer_and_the_menu_wait_for_the_write_and_then_only_block_the_syncing_card() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    assert!(drag(&mut rt, 142, "ready"));
    assert_eq!(moves(&mut rx), 1);

    assert!(!drag(&mut rt, 151, "working"));
    assert!(!menu_offers_move(&mut rt, 151));

    apply_event(
        &mut rt,
        BackendEvent::BoardMoveFinished {
            project: "core".to_owned(),
            item_key: "acme/core#142".to_owned(),
            error: None,
        },
    );
    assert!(!drag(&mut rt, 142, "working"));
    assert!(!menu_offers_move(&mut rt, 142));
    assert_eq!(moves(&mut rx), 0);

    assert!(menu_offers_move(&mut rt, 151));
    assert!(drag(&mut rt, 151, "working"));
    assert_eq!(moves(&mut rx), 1);
}

/// Opens the menu of #135, whose run failed, and returns whether it has **Retry**.
fn menu_offers_retry(rt: &mut Runtime<AppState>) -> bool {
    click_key(rt, "card-menu-btn-acme/core#135");
    assert!(rt.find("copy-number").is_some());
    let offered = rt.find("retry").is_some();
    rt.state.row_menu = None;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    offered
}

/// Catches a board that moves cards or acts on their runs before the instance is set up, though the
/// server allows it.
#[test]
fn no_card_moves_and_no_run_restarts_before_the_instance_is_set_up() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    let ready = rt.state.overview.replace(FactoryOverview::NeedsSetup {
        error_tag: "IdentityMissing".to_owned(),
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(!drag(&mut rt, 142, "ready"));
    assert!(!menu_offers_move(&mut rt, 142));
    assert!(!menu_offers_retry(&mut rt));
    assert_eq!(moves(&mut rx), 0);

    rt.state.overview = ready;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(menu_offers_move(&mut rt, 142));
    assert!(menu_offers_retry(&mut rt));
    assert!(drag(&mut rt, 142, "ready"));
    assert_eq!(moves(&mut rx), 1);
}

/// Catches a card that starts a drag though no other lane can take it.
#[test]
fn a_card_without_another_writable_lane_does_not_start_a_drag() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    let project = rt.state.projects.get_mut("core").expect("project");
    for lane in &mut project.board.lanes {
        let holds_card = lane.items().iter().any(|card| card.number == 142);
        if let BoardLaneView::WritableBoardLane {
            id,
            name,
            sources,
            origin,
            items,
            total_items,
            ..
        } = lane
            && !holds_card
        {
            *lane = BoardLaneView::ReadOnlyBoardLane {
                id: std::mem::take(id),
                name: std::mem::take(name),
                sources: std::mem::take(sources),
                origin: std::mem::take(origin),
                items: std::mem::take(items),
                total_items: *total_items,
            };
        }
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(!drag(&mut rt, 142, "ready"));
    assert_eq!(moves(&mut rx), 0);
}

use usine_rune_core::api::types::{BoardTaskCan, Can, Message};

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

/// Catches a card menu that offers the lanes to a member who can't move the card, and one that
/// gives no reason.
#[test]
fn the_menu_of_a_card_whose_move_is_refused_shows_move_to_disabled_with_the_reason() {
    let (mut rt, mut rx) = build_board_runtime();
    refuse_move(&mut rt);
    click_key(&mut rt, "card-menu-btn-acme/core#148");
    let elements = rt.elements();
    let move_to = keyed(&elements, "card-menu-move-to");
    assert_eq!(move_to.help.as_deref(), Some(REASON));
    assert!(!move_to.focusable);

    click_key(&mut rt, "card-menu-move-to");
    assert!(rt.find("card-menu-move-to-list").is_none());
    assert_eq!(moves(&mut rx), 0);
}

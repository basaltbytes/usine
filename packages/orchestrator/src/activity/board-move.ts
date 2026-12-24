import { memberActor, movedOnceKey } from "@usine/engine/activity";
import type { BoardMoveRecord } from "@usine/engine/board-moves";
import type { ItemEvent } from "@usine/engine/item-projection";
import { Option } from "effect";

/** Returns the event of a board move whose labels GitHub accepted. The log keeps one for a move. */
export const boardMoveEvent = (move: BoardMoveRecord): ItemEvent => ({
  event: { type: "item.moved", details: { fromLane: move.fromLane, toLane: move.toLane } },
  at: move.at,
  actor: memberActor(move.movedBy),
  run: Option.none(),
  loop: Option.none(),
  onceKey: movedOnceKey(move.itemKey, move.at),
});

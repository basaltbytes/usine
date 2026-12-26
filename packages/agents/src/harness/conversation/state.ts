import type { Deferred, Option } from "effect";
import type { OnDelivery } from "../../runtime.ts";
import type { Inbox, Unread } from "../receipts.ts";
import type { UserTurnText } from "../user-turn.ts";
import type { WaitState } from "./background.ts";
import type { HarnessTurn } from "./input.ts";

/** The recovery of a session from a lost harness process, from `processLost` until `recover` succeeds. */
interface Recovery {
  /** Whether an operator message or steer was queued during the recovery. */
  readonly guided: boolean;
}

/** An operator message that the harness hasn't read, and what to run when it is read or not. */
export interface QueuedMessage extends Unread {
  readonly message: UserTurnText;
  readonly onDelivery: OnDelivery;
}

/** The supervision of one conversation and the operator input that its session read. */
export interface ConversationState extends WaitState {
  /** Whether the session's last report was `SessionIdle`, which a `SessionResumed` ends. */
  readonly idleReported: boolean;
  /**
   * The session's tool-call count when it last read an operator message or steer, or `None` after
   * its own input, such as a continuation turn.
   */
  readonly operatorInput: Option.Option<number>;
  readonly closing: boolean;
  /** Completes when operator input ends the current pause. */
  readonly resume: Deferred.Deferred<void>;
  readonly inbox: Inbox<QueuedMessage>;
  /** The session's recovery from a lost harness process, or `None` outside a recovery. */
  readonly recovery: Option.Option<Recovery>;
  /** What the harness runs; see `inputWait`. */
  readonly harness: HarnessTurn;
}

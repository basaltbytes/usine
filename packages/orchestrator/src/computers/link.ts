import type { InstanceMessage, TurnMessage } from "@usine/api/computer/link";
import type { SupervisorSource } from "@usine/agents/supervisor";
import type { GitHubUserId } from "@usine/core/access";
import type { ComputerId } from "@usine/core/computer";
import type { TurnId } from "@usine/core/conversation";
import type { Cause, Deferred, Effect, Queue, Ref } from "effect";
import type { Computer } from "./store.ts";

/**
 * Why the instance ended a link: another process took the computer's ID, its member removed it, or
 * its token no longer has all of the member's access.
 */
export type LinkEnd = "replaced" | "removed" | "unauthorized";

/** How the instance reaches the computer at the other end of a link. */
export interface LinkChannel {
  /** Sends `message` to the computer. A link that is closing drops it. */
  readonly send: (message: InstanceMessage) => Effect.Effect<void>;
  /** Whether the link's token still has all of the access of its member. */
  readonly admitted: Effect.Effect<boolean>;
}

/** An open turn of a link: what the computer said about it, and the sources that it can read. */
export interface LinkedTurn {
  /**
   * The computer's messages about the turn. It ends when the link closes. While it is full, the
   * link reads no further message.
   */
  readonly messages: Queue.Queue<TurnMessage, Cause.Done>;
  /** How many bytes the two sides sent for the turn. */
  readonly bytes: Ref.Ref<number>;
  readonly sources: ReadonlyArray<SupervisorSource>;
}

/** The open link of one computer. */
export interface ComputerLink extends LinkChannel {
  readonly member: GitHubUserId;
  readonly id: ComputerId;
  /** The computer with its current name and its last report. */
  readonly computer: Ref.Ref<Computer>;
  readonly turns: Map<TurnId, LinkedTurn>;
  /** Whether the link still takes turns. */
  readonly isOpen: () => boolean;
  /** Completes when the instance ends the link. */
  readonly end: Deferred.Deferred<LinkEnd>;
}

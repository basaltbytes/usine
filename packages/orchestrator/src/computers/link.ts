import type { InstanceMessage, TurnMessage } from "@usine/api/computer/link";
import type { SupervisorSource } from "@usine/agents/supervisor";
import type { GitHubUserId } from "@usine/core/access";
import type { ComputerId } from "@usine/core/computer";
import type { TurnId } from "@usine/core/conversation";
import type { Cause, Deferred, Effect, Queue, Ref } from "effect";
import type { Computer } from "./store.ts";

/** Why a link ended for good: another process took the computer's ID, or its member removed it. */
export type LinkEnd = "replaced" | "removed";

/** An open turn of a link: what the computer said about it, and the sources that it can read. */
export interface LinkedTurn {
  /** The computer's messages about the turn. It ends when the link closes. */
  readonly messages: Queue.Queue<TurnMessage, Cause.Done>;
  readonly sources: ReadonlyArray<SupervisorSource>;
}

/** The open link of one computer. */
export interface ComputerLink {
  readonly member: GitHubUserId;
  readonly id: ComputerId;
  /** The computer with its current name and its last report. */
  readonly computer: Ref.Ref<Computer>;
  /** Sends `message` to the computer. A link that is closing drops it. */
  readonly send: (message: InstanceMessage) => Effect.Effect<void>;
  readonly turns: Map<TurnId, LinkedTurn>;
  /** Whether the link still takes turns. */
  readonly isOpen: () => boolean;
  /** Completes when the instance ends the link. */
  readonly end: Deferred.Deferred<LinkEnd>;
}

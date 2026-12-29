import {
  encodeInstanceFrame,
  type InstanceMessage,
  type TurnMessage,
} from "@usine/api/computer/link";
import type { SupervisorSource } from "@usine/agents/supervisor";
import type { GitHubUserId } from "@usine/core/access";
import type { ComputerId } from "@usine/core/computer";
import type { TurnId } from "@usine/core/conversation";
import { type Cause, type Deferred, Effect, type Option, type Queue, type Ref } from "effect";
import type { Computer } from "./store.ts";

/**
 * Why the instance ended a link: another process took the computer's ID, its member removed it, its
 * token didn't pass its check, or the instance stops.
 */
export type LinkEnd = "replaced" | "removed" | "unauthorized" | "stopped";

/** A message to a computer, with the text of its WebSocket frame. */
export interface LinkFrame {
  readonly message: InstanceMessage;
  readonly text: string;
  /** The size of `text` in UTF-8. */
  readonly bytes: number;
}

const encoder = new TextEncoder();

/** Encodes `message` as a frame. */
export const linkFrame = (message: InstanceMessage): Effect.Effect<LinkFrame> =>
  encodeInstanceFrame(message).pipe(
    Effect.orDie,
    Effect.map((text) => ({ message, text, bytes: encoder.encode(text).byteLength })),
  );

/** How the instance reaches the computer at the other end of a link. */
export interface LinkChannel {
  /** Sends `frame` to the computer. A link that is closing drops it. */
  readonly send: (frame: LinkFrame) => Effect.Effect<void>;
  /**
   * Whether the link's token still has all of the access of its member. It is false when the
   * instance can't tell.
   */
  readonly admitted: Effect.Effect<boolean>;
}

/** An open turn of a link: what the computer said about it, and the sources that it can read. */
export interface LinkedTurn {
  /**
   * The computer's messages about the turn. It ends when the link closes, or when a message to the
   * computer would take the turn beyond its bytes. While it is full, the link reads no further
   * message.
   */
  readonly messages: Queue.Queue<TurnMessage, Cause.Done>;
  /** How many bytes the frames of the turn have, in both directions. */
  readonly bytes: Ref.Ref<number>;
  readonly sources: ReadonlyArray<SupervisorSource>;
}

/** The reports that the instance asked a link for, and when it took the last one. */
export interface Reporting {
  /** How many checks the computer hasn't answered. */
  readonly asked: number;
  readonly lastAt: Option.Option<number>;
}

/** The open link of one computer. */
export interface ComputerLink extends LinkChannel {
  readonly member: GitHubUserId;
  readonly id: ComputerId;
  /** The computer with its current name and its last report, even if the store couldn't write it. */
  readonly computer: Ref.Ref<Computer>;
  readonly turns: Map<TurnId, LinkedTurn>;
  /** The turns that have a place on the computer, from before they start until they end. */
  readonly places: Set<TurnId>;
  readonly reporting: Ref.Ref<Reporting>;
  /** Whether the link still takes turns. */
  readonly isOpen: () => boolean;
  /** Completes when the instance ends the link. */
  readonly end: Deferred.Deferred<LinkEnd>;
}

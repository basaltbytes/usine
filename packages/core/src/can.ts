import { Schema } from "effect";
import { Message } from "./message.ts";

/** The action is allowed now, for the member who read the object. */
export const Allowed = Schema.Struct({ allowed: Schema.Literal(true) });
export type Allowed = typeof Allowed.Type;

/** The action is refused now, for the member who read the object, and `reason` says why. */
export const Refused = Schema.Struct({ allowed: Schema.Literal(false), reason: Message });
export type Refused = typeof Refused.Type;

/**
 * Whether one action on an object is allowed now for the member who read it. The server stays
 * the authority: an allowed action can still be refused when the state moved since, with the
 * same code.
 */
export const Can = Schema.Union([Allowed, Refused]);
export type Can = typeof Can.Type;

/** The entry of an allowed action. */
export const allowed: Allowed = { allowed: true };

/** Returns the entry of an action refused for `reason`. */
export const refused = (reason: Message): Refused => ({ allowed: false, reason });

/** Returns the sentence of a refused entry, or undefined when the action is allowed. */
export const refusal = (can: Can): string | undefined =>
  can.allowed ? undefined : can.reason.message;

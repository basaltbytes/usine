import type { Places } from "../../src/conversation/places.ts";
import { Effect } from "effect";

/** The places of members without computers, on an instance whose supervisor takes every message. */
export const instancePlaces: Pick<
  Places,
  "placeOf" | "requireAt" | "requireAccess" | "hasComputer"
> = {
  placeOf: () => Effect.die("The test chooses no place"),
  requireAt: () => Effect.void,
  requireAccess: () => Effect.undefined,
  hasComputer: () => Effect.succeed(false),
};

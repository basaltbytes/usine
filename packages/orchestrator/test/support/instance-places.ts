import type { Places } from "../../src/conversation/places.ts";
import { Effect } from "effect";

/** The places of members without computers, on an instance whose supervisor takes every message. */
export const instancePlaces: Pick<Places, "placeOf" | "requireAt" | "hasComputer"> = {
  placeOf: () => Effect.die("The test chooses no place"),
  requireAt: () => Effect.void,
  hasComputer: () => Effect.succeed(false),
};

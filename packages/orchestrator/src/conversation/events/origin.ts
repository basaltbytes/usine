import { createdEffectDecoder } from "../../operator/operations/declarations.ts";
import { jsonKey } from "@usine/core/json-key";
import type { CallEffect, PermissionRequest } from "@usine/core/permission-request";
import type { ItemKey } from "@usine/core/item";
import { DateTime, Schema } from "effect";

export const EventOrigin = Schema.NonEmptyString.pipe(Schema.brand("EventOrigin"));
export type EventOrigin = typeof EventOrigin.Type;
export const originOf = (target: CallEffect | { readonly kind: "need"; readonly id: ItemKey }) =>
  EventOrigin.make(jsonKey([target.kind, target.id]));

export const resolving = EventOrigin.make("resolving");

interface Mark {
  readonly origin: EventOrigin;
  readonly through: number | null;
  readonly snapshotAfter: number | null;
}

export const effectMarks = ({ call, state }: PermissionRequest): ReadonlyArray<Mark> => {
  if (state._tag === "Allowed" && createdEffectDecoder(call.operation) !== undefined)
    return [{ origin: resolving, through: null, snapshotAfter: null }];
  if (state._tag !== "Allowed" && state._tag !== "Ran") return [];
  const ended = state._tag === "Allowed" ? null : DateTime.toEpochMillis(state.endedAt);
  const targets =
    state._tag === "Ran" && state.created !== undefined ? [state.created] : (call.effects ?? []);
  return targets.map((target) => ({
    origin: originOf(target),
    through: target.kind === "item" ? ended : null,
    snapshotAfter: target.kind === "item" ? null : ended,
  }));
};

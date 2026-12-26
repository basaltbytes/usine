import { Effect, Layer, Option, Ref } from "effect";
import { byName, Computer, computerKey, ComputerStore, seen } from "./store.ts";

/** Provides an empty computer store in memory. Each layer build has its own state. */
export const memoryComputerStoreLayer = Layer.effect(
  ComputerStore,
  Effect.gen(function* () {
    const state = yield* Ref.make<ReadonlyMap<string, Computer>>(new Map());
    const removals = yield* Ref.make<ReadonlySet<string>>(new Set());
    return ComputerStore.of({
      list: Effect.fn("ComputerStore.list")(function* (member) {
        const all = [...(yield* Ref.get(state)).values()];
        return all.filter((computer) => computer.member === member).sort(byName);
      }),
      get: Effect.fn("ComputerStore.get")(function* (member, id) {
        return Option.fromUndefinedOr((yield* Ref.get(state)).get(computerKey(member, id)));
      }),
      see: Effect.fn("ComputerStore.see")(function* (sighting) {
        const key = computerKey(sighting.member, sighting.id);
        return yield* Ref.modify(state, (all) => {
          const computer = seen(sighting, Option.fromUndefinedOr(all.get(key)));
          return [computer, new Map(all).set(key, computer)];
        });
      }),
      rename: Effect.fn("ComputerStore.rename")(function* (member, id, name) {
        const key = computerKey(member, id);
        return yield* Ref.modify(state, (all) => {
          const stored = all.get(key);
          if (stored === undefined) return [Option.none<Computer>(), all];
          const renamed = Computer.make({ ...stored, name });
          return [Option.some(renamed), new Map(all).set(key, renamed)];
        });
      }),
      remove: Effect.fn("ComputerStore.remove")(function* (member, id) {
        const key = computerKey(member, id);
        const removed = yield* Ref.modify(state, (all) => {
          const rest = new Map(all);
          return [rest.delete(key), rest];
        });
        if (removed) yield* Ref.update(removals, (all) => new Set(all).add(key));
        return removed;
      }),
      isRemoved: Effect.fn("ComputerStore.isRemoved")(function* (member, id) {
        return (yield* Ref.get(removals)).has(computerKey(member, id));
      }),
    });
  }),
);

import { assert, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { ChangeBus, changeBusLayer, ChangeTarget } from "../src/changes.ts";
import { RepositoryName } from "../src/repository.ts";

it.effect(
  "keeps a transcript update and a later full change to the same run distinct on replay",
  () =>
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const { live, revision } = yield* bus.open;
      const run = {
        audience: { _tag: "Repository", repository: RepositoryName.make("owner/repo") },
        target: { kind: "run", id: "run-1" },
      } as const;
      yield* bus.publish([{ ...run, transcript: true }]);
      yield* bus.publish([run]);

      const delivered = yield* live.pipe(Stream.take(2), Stream.runCollect);
      assert.deepStrictEqual(delivered, [
        { revision: revision + 1, changes: [{ ...run, transcript: true }] },
        { revision: revision + 2, changes: [run] },
      ]);
      assert.deepStrictEqual((yield* bus.open).history, delivered);
    }).pipe(Effect.provide(changeBusLayer)),
);

// Catches an unknown kind, which makes a client refresh every open view for each entry.
it.effect("knows the change that an activity entry sends", () =>
  Effect.gen(function* () {
    const target = { kind: "activity-entry", id: "12" };
    const decoded = yield* Schema.decodeUnknownEffect(ChangeTarget)(target);
    assert.deepStrictEqual<unknown>(decoded, target);
  }),
);

it.effect("decodes a change to a computer, which clients read from the event stream", () =>
  Effect.gen(function* () {
    const target = { kind: "computer", id: "laptop" } as const;
    const decoded = yield* Schema.decodeEffect(ChangeTarget)(target);
    assert.deepStrictEqual(decoded, target);
  }),
);

import { assert, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { ChangeBus, changeBusLayer } from "../src/changes.ts";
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

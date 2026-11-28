import { assert, describe, it } from "@effect/vitest";
import { ItemNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { Effect } from "effect";
import { BoardLaneId, BoardMove } from "../src/operator/board.ts";
import { decodeWriteRequest, writeParameters } from "../src/operator/operations/requests.ts";

describe("decodeWriteRequest", () => {
  it.effect("decodes a write's input with its endpoint's schemas and its handler's mapping", () =>
    Effect.gen(function* () {
      const move = yield* decodeWriteRequest("moveBoardItem", {
        params: { owner: "acme", repository: "web", item: "42" },
        body: { toLane: "authored:Ready" },
      });
      assert.deepStrictEqual(
        move.input,
        BoardMove.make({
          repository: RepositoryName.make("acme/web"),
          item: ItemNumber.make(42),
          toLane: BoardLaneId.make("authored:Ready"),
        }),
      );
      const loop = yield* decodeWriteRequest("pauseProjectLoop", {
        params: { project: "alpha", loop: "review" },
        body: undefined,
      });
      assert.strictEqual(loop.input, "alpha/review");
      const unknownField = yield* decodeWriteRequest("resolveFailure", {
        params: { runId: "run-1" },
        body: { attemptId: "attempt-1", note: "extra" },
      }).pipe(Effect.flip);
      assert.strictEqual(unknownField._tag, "SchemaError");
    }),
  );

  it("stores a short loop name as the loop that the resolution found", () => {
    const resolved = LoopName.make("alpha/deploy");
    assert.deepStrictEqual(writeParameters({ operation: "pause", input: resolved }), {
      loop: "alpha/deploy",
    });
    assert.deepStrictEqual(
      writeParameters({ operation: "pauseProjectLoop", input: resolved }),
      {},
      "a project loop's path names its project already",
    );
  });
});

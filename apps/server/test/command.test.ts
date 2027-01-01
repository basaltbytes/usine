// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { runCommand } from "../src/command.ts";

// npm can wait for a registry that never answers.
it.live("stops a command that doesn't finish in time", () =>
  Effect.gen(function* () {
    const error = yield* runCommand("sleep", ["600"], ".", "100 millis").pipe(Effect.flip);
    assert.strictEqual(error.command, "sleep 600");
  }).pipe(Effect.provide(NodeServices.layer)),
);

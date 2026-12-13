// @module-tag git
// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { layer as durableTestingLayer, StubChildren } from "@usine/durable/testing";
import { Submission } from "@usine/engine/engine";
import { Context, Effect, Layer } from "effect";
import { LIVE_TEST_TIMEOUT, submission, waitFor, withLocalEngine } from "./support.ts";

it.live(
  "runs a new Attempt on the event-driven coordinator",
  () =>
    Effect.gen(function* () {
      const attempts = yield* Layer.build(durableTestingLayer());
      const children = Context.get(attempts, StubChildren);
      yield* withLocalEngine({ attemptRuntime: Layer.succeedContext(attempts) }, ({ engine }) =>
        Effect.gen(function* () {
          const accepted = yield* engine.submit(Submission.make(submission(1)));
          assert(accepted._tag === "Claimed");
          const child = yield* children.next;
          assert.include(child.request.prompt, "Complete local task 1");
          yield* child.reply("Done by the child.");
          yield* waitFor(engine, accepted.runId, "Succeeded");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  LIVE_TEST_TIMEOUT,
);

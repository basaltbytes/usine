// @module-tag timing
import { recordContracts } from "../replay/record.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, it } from "@effect/vitest";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { env } from "node:process";
import { Config, Effect, Schema, Layer } from "effect";
import { ChildBackend, ChildSessionJournal } from "../../src/runtime.ts";
import { piChildLayer, piSdkLive } from "../../src/harness/pi/pi.ts";
import { steeringContract, interruptionContract } from "./contract.ts";

/** The Pi backend, whose children save nothing. */
const piChild = piChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop));

const brain = Effect.gen(function* () {
  const decodedValue2 = yield* Config.String("USINE_PI_INTEGRATION_MODEL");
  const decodedValue1 = yield* Schema.decodeEffect(ModelId)(decodedValue2);
  return BrainSpec.make({
    harness: Harness.make("pi"),
    model: decodedValue1,
    options: { effort: Effort.make("low") },
  });
});

describe("Pi child live contract", () => {
  it.live.skipIf(env.USINE_PI_INTEGRATION_MODEL === undefined)(
    "applies guidance during an active command and records the result",
    () =>
      Effect.gen(function* () {
        const fixtureBrain = yield* brain;
        const piChildBackend = yield* ChildBackend;

        return yield* steeringContract(piChildBackend, fixtureBrain);
      }).pipe(
        Effect.provide(
          piChild.pipe(
            Layer.provideMerge(piSdkLive),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    210_000,
  );

  it.live.skipIf(env.USINE_PI_INTEGRATION_MODEL === undefined)(
    "interrupts an active command and settles the session",
    () =>
      Effect.gen(function* () {
        const fixtureBrain = yield* brain;
        const piChildBackend = yield* ChildBackend;

        return yield* interruptionContract(piChildBackend, fixtureBrain);
      }).pipe(
        Effect.provide(
          piChild.pipe(
            Layer.provideMerge(piSdkLive),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    150_000,
  );
});

recordContracts("pi");

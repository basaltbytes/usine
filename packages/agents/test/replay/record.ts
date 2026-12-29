import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { completionScenarios, openCompletionFixture, recordedValues } from "./completion.ts";
import {
  openFixture,
  openPiFixture,
  piScenarios,
  type Provider,
  type RecordedHarness,
  recordingModel,
  scenarios,
} from "./fixture.ts";
import { openCodeScenarios, openOpenCodeFixture } from "./opencode.ts";
import { runScenario } from "./scenarios.ts";
import { runToolScenario, toolProviders, toolScenariosOf } from "../contract/host-tools.ts";
import { runSupervisorScenario, supervisorProviders } from "../contract/supervisor.ts";

export const recordContracts = (harness: RecordedHarness): void => {
  if (harness === "opencode") {
    for (const scenario of openCodeScenarios)
      it.live.skipIf(recordingModel(harness) === undefined)(
        `records ${harness}: ${scenario}`,
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const fixture = yield* openOpenCodeFixture(scenario, "record");
              yield* runScenario(scenario, fixture.request, fixture.controls).pipe(
                Effect.provide(fixture.backend),
                fixture.tape.guard,
              );
              yield* fixture.save;
            }),
          ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
        240_000,
      );
    it.live.skipIf(recordingModel(harness) === undefined)(
      `records ${harness}: simple on OpenCode Go`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* openOpenCodeFixture("simple", "record", {}, "opencode-go");
            yield* runScenario("simple", fixture.request, fixture.controls).pipe(
              Effect.provide(fixture.backend),
              fixture.tape.guard,
            );
            yield* fixture.save;
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      240_000,
    );
    recordTools(harness);
    return;
  }
  if (harness === "antigravity") return;
  recordProvider(harness);
};

/** Records the tool scenarios of `harness`, if its adapter serves usine tool sets. */
const recordTools = (harness: RecordedHarness): void => {
  for (const tools of toolProviders)
    if (tools === harness)
      for (const scenario of toolScenariosOf(tools))
        it.live.skipIf(recordingModel(harness) === undefined)(
          `records ${harness}: ${scenario}`,
          () =>
            runToolScenario(tools, scenario, "record").pipe(
              Effect.scoped,
              Effect.provide([NodeServices.layer, NodeCrypto.layer]),
            ),
          240_000,
        );
};

const recordProvider = (provider: Provider): void => {
  for (const scenario of provider === "pi" ? piScenarios : scenarios)
    it.live.skipIf(recordingModel(provider) === undefined)(
      `records ${provider}: ${scenario}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture =
              provider === "pi"
                ? yield* openPiFixture(scenario, "record")
                : yield* openFixture(provider, scenario, "record");
            yield* runScenario(scenario, fixture.request, fixture.controls).pipe(
              Effect.provide(fixture.backend),
              fixture.tape.guard,
            );
            yield* fixture.save;
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      240_000,
    );
  recordTools(provider);
  for (const supervised of supervisorProviders)
    if (supervised === provider)
      it.live.skipIf(recordingModel(provider) === undefined)(
        `records ${provider}: supervisor`,
        () =>
          runSupervisorScenario(supervised, "record").pipe(
            Effect.scoped,
            Effect.provide([NodeServices.layer, NodeCrypto.layer]),
          ),
        240_000,
      );
  for (const scenario of completionScenarios)
    it.live.skipIf(recordingModel(provider) === undefined)(
      `records ${provider}: ${scenario}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* openCompletionFixture(provider, scenario, "record");
            const completion = yield* fixture.run;
            assert(Result.isSuccess(completion), "the recorded completion returns a value");
            assert.deepStrictEqual(completion.success.value, recordedValues[scenario]);
            yield* fixture.save;
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      240_000,
    );
};

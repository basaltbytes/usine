import { webhookPlugin } from "@usine/plugin-webhook";
import { InstanceId } from "@usine/core/instance";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { gitHubPlugin, gitHubLabelHandler } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { loopEffectsLayer } from "../../src/effects.ts";
import { RunningSources, TriggerSources } from "../../src/plugins/supervisor.ts";
import { bundledRegistry } from "./registry.ts";
import { celWithStreams } from "./streams.ts";
import { Option } from "effect";
import { EffectApplications } from "@usine/engine/effects";
import { Effect, Layer } from "effect";

/** Records no loop label change, for operator tests whose Loops declare none. */
export const noEffectApplications = Layer.succeed(EffectApplications)({
  history: () => Effect.succeed([]),
  expansionFailures: Effect.succeed([]),
  failures: Effect.succeed([]),
  onItem: () => Effect.succeed([]),
  failed: () => Effect.succeed([]),
});

export const testLoopEffects = loopEffectsLayer(
  InstanceId.make("00000000-0000-4000-8000-000000000001"),
).pipe(
  Layer.provide(
    Layer.effect(
      RunningSources,
      Effect.gen(function* () {
        const items = yield* GitHubItemWriter;
        const handler = gitHubLabelHandler(items);
        return RunningSources.of({
          running: () => Option.none(),
          attach: () => Effect.void,
          settled: () => Effect.void,
          tool: () => Effect.die("Unexpected tool call"),
          effect: (_name, call) => call(handler),
        });
      }),
    ),
  ),
  Layer.provide(TriggerSources.empty),
  Layer.provide(bundledRegistry([gitHubPlugin, schedulePlugin, webhookPlugin])),
  Layer.provide(celWithStreams),
);

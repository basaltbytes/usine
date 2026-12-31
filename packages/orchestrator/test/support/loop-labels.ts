import { ConfigParser } from "@usine/config/parser";
import { InstancePath } from "@usine/core/configuration";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import sentry from "@usine/plugin-sentry";
import { webhookPlugin } from "@usine/plugin-webhook";
import { InstanceId } from "@usine/core/instance";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { gitHubPlugin, gitHubLabelHandler } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { configurationCodeHost } from "../../src/credentials.ts";
import { loopEffectsLayer } from "../../src/effects.ts";
import { RunningSources, TriggerSources } from "../../src/plugins/supervisor.ts";
import { bundledRegistry } from "./registry.ts";
import { celWithStreams } from "./streams.ts";
import { Option } from "effect";
import { EffectApplications } from "@usine/engine/effects";
import { Effect, Layer } from "effect";

/** Parses loops on the streams of the `github`, `schedule` and `sentry` plugins. */
export const labelParserLayer = ConfigParser.layer.pipe(
  Layer.provide(bundledRegistry([gitHubPlugin, schedulePlugin, sentry])),
  Layer.provideMerge(MarcbachmannCelLayer),
  Layer.provide(configurationCodeHost),
);

/** Parses `source` as the file of the loop named `name`, so a test runs only a loop that saves. */
export const parsedLoop = Effect.fn("test.parsedLoop")(function* (name: string, source: string) {
  const parser = yield* ConfigParser;
  return yield* parser.parseLoopFile(InstancePath.make(`loops/${name}.md`), source);
}, Effect.provide(labelParserLayer));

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
  Layer.provide(bundledRegistry([gitHubPlugin, schedulePlugin, sentry, webhookPlugin])),
  Layer.provide(celWithStreams),
);

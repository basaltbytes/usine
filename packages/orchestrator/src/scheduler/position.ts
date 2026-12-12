import type { CodeHost } from "@usine/executor";
import { PriorityValue, evaluateLoopPriority } from "@usine/config/loop";
import { boardRepositories } from "@usine/config/project";
import { repositoryContext } from "@usine/config/payload-slices";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { Submission } from "@usine/engine/engine";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import { Effect, Option } from "effect";
import type { CurrentInstance } from "../current-instance/current-instance.ts";
import { pipelinePosition, type PipelinePosition } from "../lease-order.ts";
import { StreamCatalog } from "@usine/config/stream";
import { streamEnvironment, streamValues } from "../stream-environment.ts";
import type { TriggerSources } from "../plugins/supervisor.ts";
import type { PluginName } from "@usine/core/plugin";

/** A queued Run's position, and the plugin whose labels it waits for. */
export interface RunPosition {
  readonly position: PipelinePosition;
  /** The plugin of the Run's stream, when it wasn't running to read the Run's labels. */
  readonly awaits: Option.Option<PluginName>;
}

export const positionFields = (position: PipelinePosition) => ({
  priority: position.priority,
  ...Option.match(position.lane, {
    onNone: () => ({ positionSource: "none" }),
    onSome: ({ name, number }) => ({ positionSource: "lane", position: number, lane: name }),
  }),
});

export const positionFor = (
  instances: CurrentInstance["Service"],
  expressions: ExpressionEngine["Service"],
  streams: StreamCatalog["Service"],
  sources: TriggerSources["Service"],
  host: CodeHost["Service"],
) =>
  Effect.fn("WorkerScheduler.position")(function* (runId: RunId, submission: Submission) {
    yield* Effect.annotateCurrentSpan({ runId, loop: submission.loop });
    const { config, loops } = yield* instances.get;
    const loop = loops.find(({ name }) => name === submission.loop);
    const repository = boardRepositories(config).find(
      ({ name }) =>
        canonicalRepositoryName(name) === canonicalRepositoryName(submission.repository),
    );
    const url = host.webUrl(submission.repository);
    const priority =
      loop === undefined
        ? PriorityValue.make(0)
        : yield* streamEnvironment(loop.trigger.on).pipe(
            Effect.flatMap((environment) =>
              evaluateLoopPriority(expressions, loop, environment, {
                repo: repositoryContext({ name: submission.repository }, url),
                ...streamValues(loop.trigger.on, submission.event.payload),
              }),
            ),
            Effect.provideService(StreamCatalog, streams),
            Effect.catch((error) =>
              Effect.logWarning("Priority evaluation failed; using zero", {
                runId,
                loop: submission.loop,
                eventId: submission.event.id,
                expression: error.source,
                errorTag: error._tag,
                message: error.message,
              }).pipe(Effect.as(PriorityValue.make(0))),
            ),
          );
    const lanes = repository?.lanes ?? [];
    const stream = loop?.trigger.on;
    const unread = (awaits: Option.Option<PluginName>): RunPosition => ({
      position: pipelinePosition(priority, lanes, []),
      awaits,
    });
    // Lanes order the items by their labels, so a Run on a stream without labels has no position.
    if (
      lanes.length === 0 ||
      stream === undefined ||
      !Option.exists(streams.get(stream), ({ labels }) => labels)
    )
      return unread(Option.none());
    const fields = { runId, loop: submission.loop, eventId: submission.event.id };
    return yield* sources.labels(stream, submission.event.payload).pipe(
      Effect.map((labels): RunPosition => ({
        position: pipelinePosition(priority, lanes, labels),
        awaits: Option.none(),
      })),
      Effect.catchTag("SourceHandlerError", (error) =>
        error.reason === "unavailable" && Option.isSome(error.plugin)
          ? Effect.logWarning(
              "The plugin of the Run's stream isn't running; the Run waits for a worker slot without a lane position until the plugin starts",
              { ...fields, plugin: error.plugin.value, message: error.message },
            ).pipe(Effect.as(unread(error.plugin)))
          : Effect.fail(error),
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          "The Run's Event has no labels to read; the Run waits for a worker slot without a lane position",
          { ...fields, errorTag: error._tag, message: error.message },
        ).pipe(Effect.as(unread(Option.none()))),
      ),
    );
  });

import { CodeHost } from "@usine/executor";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { matchesLoop } from "@usine/config/project";
import { StreamCatalog } from "@usine/config/stream";
import { sameAgent } from "@usine/core/agent";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { Submission } from "@usine/engine/engine";
import {
  type AdmissionSettings,
  savedSettings,
  TriggerCondition,
  TriggerRecheck,
} from "@usine/engine/trigger-condition";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { Effect, Layer, Option, Result } from "effect";
import { CiFixRecheck } from "./ci/fix-recheck.ts";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { evaluateTrigger } from "./plugins/intake/evaluation.ts";
import { TriggerSources } from "./plugins/supervisor.ts";
import { resolveTriggerLoop, runSettings } from "./trigger-submission.ts";

const logFields = (submission: Submission) => ({
  loop: submission.loop,
  repository: submission.repository,
  itemKey: submission.itemKey,
});

/**
 * Re-evaluates a queued Event's trigger against its Item's current state, which the source of the
 * Loop's stream reads with its `current` handler. A trigger on a stream without items matches.
 * Returns `ItemGone` when the source reports the Item gone, and `Undetermined` when the source
 * can't tell, isn't running, or doesn't answer within five seconds, or when the Item's labels
 * can't be read or its `if:` can't be evaluated. A queued CI fix goes to `CiFixRecheck`. A queued
 * trigger match keeps its saved settings, except that it takes its Loop's current item mode and
 * worker targets, and the loaded definition of its Loop's Agent, so a run held for the Agent's
 * configuration opens with the corrected Agent. The settings don't depend on the Item, so an
 * `Undetermined` recheck carries them too.
 */
export const triggerConditionLayer: Layer.Layer<
  TriggerCondition,
  never,
  | CiFixRecheck
  | CurrentInstance
  | ExpressionEngine
  | StreamCatalog
  | TriggerSources
  | ItemProjectionReader
  | CodeHost
> = Layer.effect(
  TriggerCondition,
  Effect.gen(function* () {
    const expressions = yield* ExpressionEngine;
    const streams = yield* StreamCatalog;
    const sources = yield* TriggerSources;
    const projections = yield* ItemProjectionReader;
    const host = yield* CodeHost;
    const ciFixes = yield* CiFixRecheck;
    const instances = yield* CurrentInstance;

    /** Returns the descriptor of `loop`'s stream, which the parser registered for a loaded loop. */
    const descriptorOf = (loop: LoopFile) =>
      Option.match(streams.get(loop.trigger.on), {
        onNone: () =>
          Effect.die(
            `A loaded loop listens to ${loop.trigger.on}, which isn't a registered stream`,
          ),
        onSome: Effect.succeed,
      });

    /**
     * Returns the trigger match's saved settings with the loaded definition of its Loop's Agent, or
     * with its saved Agent if the roster no longer has the Loop's Agent.
     */
    const withLoadedAgent = Effect.fn("TriggerCondition.withLoadedAgent")(function* (
      instance: LoadedInstance,
      loop: LoopFile,
      submission: Submission,
    ) {
      const saved = savedSettings(submission);
      const resolved = yield* Effect.result(resolveTriggerLoop(instance, loop));
      if (Result.isFailure(resolved)) {
        yield* Effect.logWarning(
          "Queued trigger match's Loop lost its rostered Agent; it keeps its saved Agent",
          { ...logFields(submission), agent: resolved.failure.agent },
        );
        return saved;
      }
      const loaded = resolved.success.agent;
      if (sameAgent(saved.agent, loaded)) return saved;
      yield* Effect.logInfo("Queued trigger match takes the loaded definition of its Agent", {
        ...logFields(submission),
        savedAgent: saved.agent.name,
        savedModel: saved.agent.brain.model,
        agent: loaded.name,
        model: loaded.brain.model,
      });
      return { ...saved, agent: loaded } satisfies AdmissionSettings;
    });

    /** Reads the Item's current state from its source and evaluates the trigger against it. */
    const evaluate = Effect.fn("TriggerCondition.evaluate")(function* (
      loop: LoopFile,
      repository: ManagedRepo,
      submission: Submission,
      saved: AdmissionSettings,
    ) {
      const stream = yield* descriptorOf(loop);
      const { itemMode, loopWorkers } = runSettings(loop, stream);
      const settings = { ...saved, itemMode, loopWorkers };
      const fields = { ...logFields(submission), stream: loop.trigger.on };
      const undetermined = TriggerRecheck.Undetermined({ settings });
      if (stream.subject === "none") return TriggerRecheck.Matches({ settings });
      const projection = yield* Effect.result(
        stream.projectsItem ? projections.get(submission.itemKey) : Effect.succeedNone,
      );
      if (Result.isFailure(projection)) {
        yield* Effect.logWarning("Could not read the queued item projection", {
          ...fields,
          error: projection.failure,
        });
        return undetermined;
      }
      const observed = Option.flatMap(projection.success, (item) => item.repository);
      if (
        stream.projectsItem &&
        stream.repository === "source" &&
        Option.isNone(observed) &&
        Option.isSome(loop.repository)
      ) {
        yield* Effect.logWarning("The queued item's source repository is unknown", fields);
        return undetermined;
      }
      const source = Option.getOrElse(observed, () => repository.name);
      const read = yield* Effect.result(
        sources.current({
          stream: loop.trigger.on,
          repository: source,
          item: submission.itemKey,
          observedAt: submission.event.receivedAt,
          payload: submission.event.payload,
        }),
      );
      if (Result.isFailure(read)) {
        yield* Effect.logWarning("Trigger re-check could not read the Item's current state", {
          ...fields,
          plugin: read.failure.plugin,
          errorTag: read.failure._tag,
          reason: read.failure.reason,
          message: read.failure.message,
        });
        return undetermined;
      }
      const current = read.success;
      if (current._tag === "Unknown") {
        yield* Effect.logWarning("The Item's source can't tell its current state", {
          ...fields,
          reason: current.reason,
        });
        return undetermined;
      }
      if (current._tag === "Superseded") {
        yield* Effect.logInfo("Skipped a superseded observation", fields);
        return TriggerRecheck.NoLongerMatches();
      }
      if (current._tag === "Gone") {
        yield* Effect.logInfo(
          "Queued Event's Item is gone from its source; its Events are revoked",
          fields,
        );
        return TriggerRecheck.ItemGone();
      }
      const currentSize = () =>
        Option.flatMap(sources.owner(loop.trigger.on), (owner) =>
          Option.map(
            sources.pullRequest(owner, loop.trigger.on, current.payload),
            (reading) => reading.size,
          ),
        );
      const verdict = yield* evaluateTrigger(
        loop,
        stream.repository === "none" ? undefined : { name: source },
        current.payload,
        sources.labels,
      ).pipe(
        Effect.provideService(ExpressionEngine, expressions),
        Effect.provideService(StreamCatalog, streams),
        Effect.provideService(CodeHost, host),
        Effect.result,
      );
      if (Result.isFailure(verdict)) {
        const error = verdict.failure;
        yield* Effect.logWarning("Trigger re-check could not evaluate the Item's current state", {
          ...fields,
          errorTag: error._tag,
          message: error.message,
        });
        return TriggerRecheck.Undetermined({ settings, size: currentSize() });
      }
      yield* Effect.logInfo("Queued Event re-evaluated against the Item's current state", {
        ...fields,
        holds: verdict.success === "matched",
        reason: verdict.success,
      });
      if (verdict.success !== "matched") return TriggerRecheck.NoLongerMatches();
      return TriggerRecheck.Matches({ settings, size: currentSize() });
    });

    const recheck = Effect.fn("TriggerCondition.recheck")(function* (submission: Submission) {
      const fields = logFields(submission);
      yield* Effect.annotateCurrentSpan(fields);
      const instance = yield* instances.get;
      const loop = instance.loops.find(({ name }) => name === submission.loop);
      if (loop === undefined) {
        yield* Effect.logInfo("Queued Event belongs to a Loop that is no longer loaded", fields);
        return TriggerRecheck.NoLongerMatches();
      }
      const repository = instance.config.repos.find(
        ({ name }) =>
          canonicalRepositoryName(name) === canonicalRepositoryName(submission.repository),
      );
      if (repository === undefined || !matchesLoop(instance.config, loop, repository)) {
        yield* Effect.logInfo("Queued Event's repository is no longer watched by its Loop", {
          ...fields,
          managed: repository !== undefined,
        });
        return TriggerRecheck.NoLongerMatches();
      }
      if (Option.isSome(submission.ciFailureHead)) {
        return yield* ciFixes.recheck(instance, loop, repository, submission);
      }
      const settings = yield* withLoadedAgent(instance, loop, submission);
      return yield* evaluate(loop, repository, submission, settings);
    });

    return { recheck };
  }),
);

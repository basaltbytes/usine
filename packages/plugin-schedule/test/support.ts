import { CycleGeneration } from "@usine/core/cycle-budget";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { Claimed } from "@usine/core/run/submission";
import { EventId } from "@usine/core/event";
import { RunId } from "@usine/core/run";
import { PluginError } from "@usine/plugin";
import {
  type IntakeResult,
  LoopEvaluationFailure,
  type Observation,
  type SubscribedLoop,
  type Subscriptions,
  type TriggerIntake,
} from "@usine/plugin/source";
import { testHost } from "@usine/plugin/testing";
import { DateTime, Effect, Option } from "effect";
import { schedulePlugin, scheduleStream } from "../src/plugin.ts";

/** The fake host services of the schedule plugin, with no settings. */
export const scheduleHost = testHost(schedulePlugin, { settings: {} });

/** Returns a subscribed schedule loop on `repositories` with `cron` in `tz`. */
export const scheduleLoop = (
  cron: string,
  options: {
    readonly name?: string;
    readonly tz?: string;
    readonly repositories?: ReadonlyArray<string>;
  } = {},
): SubscribedLoop => ({
  name: LoopName.make(options.name ?? "scheduled-maintenance"),
  stream: scheduleStream.name,
  settings: { cron, tz: options.tz ?? "UTC" },
  label: [],
  without: [],
  repositories: (options.repositories ?? ["basaltbytes/usine"]).map((name) =>
    RepositoryName.make(name),
  ),
  key: jsonKey([cron, options.tz ?? "UTC"]),
  backfill: false,
  since: DateTime.makeUnsafe(0),
});

/** The subscriptions of `loops`, whose repositories declare no label. */
export const subscribed = (loops: ReadonlyArray<SubscribedLoop>): Subscriptions => ({
  loops,
  repositories: [...new Set(loops.flatMap(({ repositories }) => repositories))].map(
    (repository) => ({ repository, labels: [] }),
  ),
});

/** What a fake intake answers for an observation. */
export type Answer = "submit" | "skip" | "evaluation-failure" | "fail";

/**
 * Returns an intake that records each observation in `observed` and answers it with `answer`:
 * a claimed run, no match, a loop that couldn't evaluate the tick, or a failure of the core.
 */
export const recordingIntake = (
  observed: Array<Observation>,
  answer: (observation: Observation) => Answer = () => "submit",
): TriggerIntake => {
  const unused = () => Effect.die("the schedule source doesn't call this");
  return {
    generation: () => Effect.succeed(CycleGeneration.make(0)),
    observe: (observation) =>
      Effect.suspend((): Effect.Effect<IntakeResult, PluginError> => {
        observed.push(observation);
        const id = String(observed.length);
        switch (answer(observation)) {
          case "submit":
            return Effect.succeed({
              submissions: [
                Claimed.make({ eventId: EventId.make(id), runId: RunId.make(`run-${id}`) }),
              ],
              revokedRuns: 0,
              failures: [],
            });
          case "skip":
            return Effect.succeed({ submissions: [], revokedRuns: 0, failures: [] });
          case "evaluation-failure":
            return Effect.succeed({
              submissions: [],
              revokedRuns: 0,
              failures: [
                LoopEvaluationFailure.make({
                  loop: Option.getOrThrow(observation.loops)[0] ?? LoopName.make("unknown"),
                  stage: "prompt",
                  expression: Option.none(),
                  errorTag: "ConfigFileError",
                  message: "No such key",
                }),
              ],
            });
          case "fail":
            return Effect.fail(PluginError.make({ message: "database is locked" }));
        }
      }),
    gone: unused,
    previous: () => Effect.succeedNone,
    unsettled: unused,
    resets: unused(),
    acknowledge: unused,
    labelCatalog: unused,
    completed: unused,
    signal: unused,
  };
};

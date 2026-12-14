import type { CodeHost } from "@usine/executor";
import { workContext } from "../../credentials.ts";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import {
  type StreamCatalog,
  triggerLabelMatch,
  type TriggerLabelMatch,
} from "@usine/config/stream";
import type { GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import type { StreamName } from "@usine/core/plugin";
import {
  type ExpressionCheckError,
  ExpressionEngine,
  type ExpressionError,
  type ExpressionEvaluationError,
} from "@usine/expression/expression-engine";
import { Array as Arr, Effect, Result, type Schema } from "effect";
import { payloadLabels } from "../../item-labels.ts";
import { streamEnvironment, streamValues } from "../../stream-environment.ts";

/** Reads an item's labels from its payload: the `labels` handler of the item's source. */
export type LabelsReader<E = InvalidItemLabelsError> = (
  stream: StreamName,
  payload: Schema.Json,
) => Effect.Effect<ReadonlyArray<GitHubLabelName>, E>;

/** Whether a trigger matched an Item and, when it didn't, which of its checks rejected the Item. */
export type TriggerVerdict = TriggerLabelMatch | "condition-false";

/**
 * Compares `payload`'s labels, read with `labels`, with `loop`'s `label` and `without` lists. A
 * trigger without either list matches without reading the labels, as on a stream whose items have
 * none, where the parser refuses both lists.
 */
const labelMatch = <E>(
  loop: Pick<LoopFile, "trigger">,
  payload: Schema.JsonObject,
  labels: LabelsReader<E>,
): Effect.Effect<TriggerLabelMatch, E> => {
  const { label, without } = loop.trigger;
  if (label.length === 0 && without.length === 0) return Effect.succeed("matched");
  return labels(loop.trigger.on, payload).pipe(
    Effect.map((read) => triggerLabelMatch(loop.trigger, read)),
  );
};

/**
 * Returns `matched` when `loop`'s trigger matches one Item of `repository`, given the Item's
 * payload slice: the Item has the trigger's labels, read with `labels`, and its `if:` holds.
 * Otherwise returns the check that rejected the Item. `if:` is evaluated only when the labels hold.
 */
export const evaluateTrigger = <E>(
  loop: Pick<LoopFile, "trigger">,
  repository: Pick<ManagedRepo, "name"> | undefined,
  payload: Schema.JsonObject,
  labels: LabelsReader<E>,
): Effect.Effect<
  TriggerVerdict,
  ExpressionError | E,
  ExpressionEngine | StreamCatalog | CodeHost
> =>
  Effect.gen(function* () {
    const matched = yield* labelMatch(loop, payload, labels);
    if (matched !== "matched") return matched;
    if (loop.trigger.if === undefined) return "matched";
    const expressions = yield* ExpressionEngine;
    const environment = yield* streamEnvironment(loop.trigger.on);
    const holds = yield* expressions.evaluateBoolean(
      loop.trigger.if,
      environment,
      repository === undefined
        ? { ...streamValues(loop.trigger.on, payload) }
        : { repo: yield* workContext(repository), ...streamValues(loop.trigger.on, payload) },
    );
    return holds ? "matched" : "condition-false";
  });

/**
 * Whether `loop`'s trigger matches each of `payloads`, checking its `if:` once and evaluating it
 * only on the payloads that have the trigger's labels. Results follow the order of `payloads`,
 * each with its own label or evaluation failure; a check failure fails the whole call.
 */
export const evaluateTriggerOnEach = (
  loop: Pick<LoopFile, "trigger">,
  repository: Pick<ManagedRepo, "name">,
  payloads: ReadonlyArray<Schema.JsonObject>,
  labels: LabelsReader = payloadLabels,
): Effect.Effect<
  ReadonlyArray<Result.Result<boolean, ExpressionEvaluationError | InvalidItemLabelsError>>,
  ExpressionCheckError,
  ExpressionEngine | StreamCatalog | CodeHost
> =>
  Effect.gen(function* () {
    const matches = yield* Effect.forEach(payloads, (payload) =>
      Effect.result(labelMatch(loop, payload, labels)),
    );
    const condition = loop.trigger.if;
    if (condition === undefined) return matches.map(Result.map((match) => match === "matched"));
    const labelled = Arr.filterMap(Arr.zip(payloads, matches), ([item, match], index) =>
      Result.isSuccess(match) && match.success === "matched"
        ? Result.succeed({ index, item })
        : Result.failVoid,
    );
    const expressions = yield* ExpressionEngine;
    const repo = yield* workContext(repository);
    const environment = yield* streamEnvironment(loop.trigger.on);
    const evaluated = yield* expressions.evaluateBooleanEach(
      condition,
      environment,
      labelled.map(({ item }) => ({ repo, ...streamValues(loop.trigger.on, item) })),
    );
    if (evaluated.length !== labelled.length)
      return yield* Effect.die(
        new Error(`Expected ${labelled.length} \`if:\` results, got ${evaluated.length}`),
      );
    const conditions = new Map(
      Arr.zip(labelled, evaluated).map(([{ index }, holds]) => [index, holds]),
    );
    return matches.map((match, index) =>
      Result.flatMap(match, (labelsHold) =>
        labelsHold === "matched"
          ? (conditions.get(index) ?? Result.succeed(false))
          : Result.succeed(false),
      ),
    );
  });

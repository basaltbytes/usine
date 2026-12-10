import { jsonKey } from "@usine/core/json-key";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import {
  type StreamCatalog,
  triggerLabelMatch,
  type TriggerLabelMatch,
} from "@usine/config/stream";
import { repositoryContext } from "@usine/config/payload-slices";
import type { StreamName } from "@usine/core/plugin";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey } from "@usine/core/event";
import { CommitSha, RepositoryRevision, canonicalRepositoryName } from "@usine/core/repository";
import { RunEngine, type RevokeScope, type SubmissionResult } from "@usine/engine/engine";
import { gitHubItemKey, type ObservedItem } from "./repository-sync.ts";
import {
  type ExpressionCheckError,
  ExpressionEngine,
  type ExpressionError,
  type ExpressionEvaluationError,
} from "@usine/expression/expression-engine";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { Array as Arr, DateTime, Effect, Option, Result, Schema } from "effect";
import {
  DEFAULT_BRANCH_REVISION,
  readBoardLanes,
  type ResolvedLoop,
  submissionLogFields,
  triggerSubmission,
} from "../trigger-submission.ts";
import { LoopEvaluationFailure } from "./evaluation-failures.ts";
import { CiFixState, needsCiFix } from "./ci-fix-state.ts";
import { InvalidItemLabelsError } from "@usine/core/label";
import { payloadLabels } from "../item-labels.ts";
import { GitHubIdentity } from "@usine/github/identity";
import { projectionSource, pullRequestSource } from "../plugins/bundled/github/streams.ts";
import { scheduleStream } from "../plugins/bundled/schedule/streams.ts";
import { streamEnvironment } from "../stream-environment.ts";

const decodeCiFixState = Schema.decodeUnknownOption(CiFixState);

interface ItemCycle {
  readonly submissions: ReadonlyArray<SubmissionResult>;
  readonly revokedRuns: number;
  /** Loops that couldn't evaluate the Item; the Item's other Loops still ran. */
  readonly failures: ReadonlyArray<LoopEvaluationFailure>;
}

const eventKey = (
  loop: LoopFile,
  repository: ManagedRepo,
  { projection: item, cycleGeneration }: ObservedItem,
): DedupKey =>
  DedupKey.make(
    jsonKey([
      loop.name,
      canonicalRepositoryName(repository.name),
      item.number,
      item.contentHash,
      // Keep pre-budget identities, and make every reset a new Event with the current rendered
      // task, Agent, and limit.
      ...(cycleGeneration === 0 ? [] : [cycleGeneration]),
    ]),
  );

/** Whether a trigger matched an Item and, when it didn't, which of its checks rejected the Item. */
export type TriggerVerdict = TriggerLabelMatch | "condition-false";

/**
 * Compares `payload`'s labels with `loop`'s `label` and `without` lists. A trigger without either
 * list matches without reading the labels; otherwise fails if the payload's labels don't decode.
 */
const labelMatch = (
  loop: LoopFile,
  payload: Schema.JsonObject,
): Effect.Effect<TriggerLabelMatch, InvalidItemLabelsError> => {
  const { label, without } = loop.trigger;
  if (loop.trigger.on === scheduleStream.name || (label.length === 0 && without.length === 0))
    return Effect.succeed("matched");
  return payloadLabels(loop.trigger.on, payload).pipe(
    Effect.mapBoth({
      onSuccess: (labels) => triggerLabelMatch(loop.trigger, labels),
      onFailure: (error) => InvalidItemLabelsError.make({ message: error.message }),
    }),
  );
};

/**
 * Returns `matched` when `loop`'s trigger matches one Item of `repository`, given the Item's
 * payload slice: the Item has the trigger's labels, and its `if:` holds. Otherwise returns the
 * check that rejected the Item. `if:` is evaluated only when the labels hold.
 */
export const evaluateTrigger = (
  loop: LoopFile,
  repository: ManagedRepo,
  payload: Schema.JsonObject,
): Effect.Effect<
  TriggerVerdict,
  ExpressionError | InvalidItemLabelsError,
  ExpressionEngine | StreamCatalog
> =>
  Effect.gen(function* () {
    const labels = yield* labelMatch(loop, payload);
    if (labels !== "matched") return labels;
    if (loop.trigger.if === undefined) return "matched";
    const expressions = yield* ExpressionEngine;
    const environment = yield* streamEnvironment(loop.trigger.on);
    const holds = yield* expressions.evaluateBoolean(loop.trigger.if, environment, {
      repo: repositoryContext(repository),
      item: payload,
    });
    return holds ? "matched" : "condition-false";
  });

/**
 * Whether `loop`'s trigger matches each of `payloads`, checking its `if:` once and evaluating it
 * only on the payloads that have the trigger's labels. Results follow the order of `payloads`,
 * each with its own label or evaluation failure; a check failure fails the whole call.
 */
export const evaluateTriggerOnEach = (
  loop: LoopFile,
  repository: ManagedRepo,
  payloads: ReadonlyArray<Schema.JsonObject>,
): Effect.Effect<
  ReadonlyArray<Result.Result<boolean, ExpressionEvaluationError | InvalidItemLabelsError>>,
  ExpressionCheckError,
  ExpressionEngine | StreamCatalog
> =>
  Effect.gen(function* () {
    const labels = yield* Effect.forEach(payloads, (payload) =>
      Effect.result(labelMatch(loop, payload)),
    );
    const condition = loop.trigger.if;
    if (condition === undefined) return labels.map(Result.map((match) => match === "matched"));
    const labelled = Arr.filterMap(Arr.zip(payloads, labels), ([item, match], index) =>
      Result.isSuccess(match) && match.success === "matched"
        ? Result.succeed({ index, item })
        : Result.failVoid,
    );
    const expressions = yield* ExpressionEngine;
    const repo = repositoryContext(repository);
    const environment = yield* streamEnvironment(loop.trigger.on);
    const evaluated = yield* expressions.evaluateBooleanEach(
      condition,
      environment,
      labelled.map(({ item }) => ({ repo, item })),
    );
    if (evaluated.length !== labelled.length)
      return yield* Effect.die(
        new Error(`Expected ${labelled.length} \`if:\` results, got ${evaluated.length}`),
      );
    const conditions = new Map(
      Arr.zip(labelled, evaluated).map(([{ index }, holds]) => [index, holds]),
    );
    return labels.map((match, index) =>
      Result.flatMap(match, (labelsHold) =>
        labelsHold === "matched"
          ? (conditions.get(index) ?? Result.succeed(false))
          : Result.succeed(false),
      ),
    );
  });

/**
 * Evaluates a projected Item against its repository's active Loops and submits or revokes Runs.
 * `board` is the repository with its Project's lanes, which name the lane each Run is triggered
 * from. Returns label, `if:`, and prompt failures per Loop; fails on Run and storage errors.
 */
export const evaluateItem = Effect.fn("PollingTriggers.evaluateItem")(function* (
  repository: ManagedRepo,
  board: Option.Option<ManagedRepo>,
  resolved: ReadonlyArray<ResolvedLoop>,
  observed: ObservedItem,
) {
  const { projection: item, cycleGeneration } = observed;
  yield* Effect.annotateCurrentSpan({
    repository: repository.name,
    item: item.number,
  });
  const expressions = yield* ExpressionEngine;
  const identity = yield* GitHubIdentity;
  const config = yield* ConfigParser;
  const runs = yield* RunEngine;
  const loops = resolved.filter(({ loop }) => projectionSource(loop.trigger.on) === item.source);
  const payload = item.payload;
  const context = { repo: repositoryContext(repository), item: payload };
  if (loops.length === 0) {
    yield* Effect.logDebug("Item projected without any matching repository Loop", {
      repository: repository.name,
      item: item.number,
      stream: item.source,
    });
    return { submissions: [], revokedRuns: 0, failures: [] } satisfies ItemCycle;
  }
  const submissions: Array<SubmissionResult> = [];
  // Projections store generic JSON; decode the GitHub PR revision at this boundary.
  let revision = DEFAULT_BRANCH_REVISION;
  let revokeScope: RevokeScope = "all";
  if (item.source === pullRequestSource) {
    const headCommit = yield* Schema.decodeUnknownEffect(CommitSha)(payload.headRefOid).pipe(
      Effect.mapError(() =>
        InvalidGitHubResponseError.make({
          operation: "fetch-pull-request-snapshot",
          message: "The pull request payload has no valid head commit",
          detail: `pull request #${item.number} has no full headRefOid`,
        }),
      ),
    );
    revision = RepositoryRevision.make(headCommit);
    if (Option.exists(decodeCiFixState(payload), needsCiFix)) {
      revokeScope = { openCiHead: headCommit };
    }
  }
  const failures: Array<LoopEvaluationFailure> = [];
  let revokedRuns = 0;
  for (const { agent, loop } of loops) {
    yield* Effect.annotateCurrentSpan({ loop: loop.name, agent: agent.name });
    const matches = yield* Effect.result(evaluateTrigger(loop, repository, payload));
    // Labels that don't decode or a failed `if:` give no answer about the match, so the Item's
    // queued Runs stay as they are.
    if (Result.isFailure(matches)) {
      const failure = matches.failure;
      failures.push(
        LoopEvaluationFailure.make({
          loop: loop.name,
          ...(failure._tag === "InvalidItemLabelsError"
            ? { stage: "labels", expression: Option.none() }
            : { stage: "if", expression: Option.some(failure.source) }),
          errorTag: failure._tag,
          message: failure.message,
        }),
      );
      continue;
    }
    if (matches.success !== "matched") {
      yield* Effect.logInfo("Item did not match its loop trigger", {
        repository: repository.name,
        loop: loop.name,
        agent: agent.name,
        item: item.number,
        reason: matches.success,
      });
      const revoked = yield* runs.revoke(loop.name, item.itemKey, revokeScope);
      revokedRuns += revoked.length;
      if (revoked.length > 0) {
        yield* Effect.logInfo("Item stopped matching; revoked its unstarted runs", {
          repository: repository.name,
          loop: loop.name,
          agent: agent.name,
          item: item.number,
          reason: matches.success,
          runIds: revoked.join(", "),
        });
      }
      continue;
    }

    const dedupKey = eventKey(loop, repository, observed);
    const receivedAt = yield* DateTime.now;
    const rendered = yield* Effect.result(config.renderPrompt(loop, context));
    if (Result.isFailure(rendered)) {
      failures.push(
        LoopEvaluationFailure.make({
          loop: loop.name,
          stage: "prompt",
          expression: rendered.failure.expression,
          errorTag: rendered.failure._tag,
          message: rendered.failure.message,
        }),
      );
      continue;
    }
    const submission = yield* triggerSubmission(expressions, identity.kind, {
      dedupKey,
      cycleGeneration,
      itemKey: item.itemKey,
      lanes: yield* readBoardLanes(board),
      loop,
      payload,
      receivedAt,
      repository,
      revision,
      task: AttemptTask.make(rendered.success),
      agent,
    });
    const submitted = yield* runs.submit(submission);
    yield* Effect.logInfo("Submitted matching item state", {
      repository: repository.name,
      loop: loop.name,
      agent: agent.name,
      item: item.number,
      contentHash: item.contentHash,
      revision,
      result: submitted._tag,
      ...submissionLogFields(submitted),
    });
    submissions.push(submitted);
  }
  return { submissions, revokedRuns, failures } satisfies ItemCycle;
});

/**
 * Revokes the unstarted Runs of the deleted issue or pull request `number` for each active Loop on
 * `stream`, and returns how many it revoked. Running Attempts continue.
 */
export const revokeMissingItem = Effect.fn("PollingTriggers.revokeMissingItem")(function* (
  repository: ManagedRepo,
  resolved: ReadonlyArray<ResolvedLoop>,
  stream: StreamName,
  number: number,
) {
  yield* Effect.annotateCurrentSpan({ repository: repository.name, item: number });
  const runs = yield* RunEngine;
  const itemKey = gitHubItemKey(repository.name, number);
  let revokedRuns = 0;
  for (const { agent, loop } of resolved.filter(({ loop }) => loop.trigger.on === stream)) {
    const revoked = yield* runs.revoke(loop.name, itemKey);
    revokedRuns += revoked.length;
    if (revoked.length > 0) {
      yield* Effect.logInfo("Item is gone from GitHub; revoked its unstarted runs", {
        repository: repository.name,
        loop: loop.name,
        agent: agent.name,
        item: number,
        runIds: revoked.join(", "),
      });
    }
  }
  return revokedRuns;
});

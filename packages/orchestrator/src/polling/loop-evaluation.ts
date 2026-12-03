import { jsonKey } from "@usine/core/json-key";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { triggerCondition, triggerLabelsHold } from "@usine/config/trigger";
import { environmentFor, repositoryContext } from "@usine/config/payload-slices";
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
import { DateTime, Effect, Option, Result, Schema } from "effect";
import {
  DEFAULT_BRANCH_REVISION,
  type ResolvedLoop,
  submissionLogFields,
  triggerSubmission,
} from "../trigger-submission.ts";
import { LoopEvaluationFailure } from "./evaluation-failures.ts";
import { CiFixState, needsCiFix } from "./ci-fix-state.ts";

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

// Issue and pull request payloads always have labels; a payload without them has none.
const decodeLabelNames = Schema.decodeUnknownOption(
  Schema.Struct({
    labels: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  }),
);

/** Whether `payload` has the labels that `loop`'s trigger declares in `label` and `without`. */
const labelsHold = (loop: LoopFile, payload: Schema.JsonObject): boolean =>
  triggerLabelsHold(
    loop.trigger,
    Option.match(decodeLabelNames(payload), {
      onNone: () => [],
      onSome: ({ labels }) => labels.nodes.map(({ name }) => name),
    }),
  );

/**
 * Whether `loop`'s trigger matches one Item of `repository`, given the Item's payload slice: the
 * Item has the trigger's labels, and its `if:` holds. `if:` is evaluated only when the labels hold.
 */
export const evaluateTrigger = (
  loop: LoopFile,
  repository: ManagedRepo,
  payload: Schema.JsonObject,
): Effect.Effect<boolean, ExpressionError, ExpressionEngine> =>
  Effect.gen(function* () {
    if (!labelsHold(loop, payload)) return false;
    const condition = triggerCondition(loop.trigger);
    if (Option.isNone(condition)) return true;
    const expressions = yield* ExpressionEngine;
    return yield* expressions.evaluateBoolean(condition.value, environmentFor(loop.trigger.on), {
      repo: repositoryContext(repository),
      item: payload,
    });
  });

/**
 * Whether `loop`'s trigger matches each of `payloads`, checking its `if:` once and evaluating it
 * only on the payloads that have the trigger's labels. Results follow the order of `payloads`,
 * each with its own evaluation failure; a check failure fails the whole call.
 */
export const evaluateTriggerOnEach = (
  loop: LoopFile,
  repository: ManagedRepo,
  payloads: ReadonlyArray<Schema.JsonObject>,
): Effect.Effect<
  ReadonlyArray<Result.Result<boolean, ExpressionEvaluationError>>,
  ExpressionCheckError,
  ExpressionEngine
> =>
  Effect.gen(function* () {
    const labelled = payloads.map((payload) => labelsHold(loop, payload));
    const condition = triggerCondition(loop.trigger);
    if (Option.isNone(condition)) return labelled.map((holds) => Result.succeed(holds));
    const expressions = yield* ExpressionEngine;
    const repo = repositoryContext(repository);
    const evaluated = yield* expressions.evaluateBooleanEach(
      condition.value,
      environmentFor(loop.trigger.on),
      payloads.filter((_, index) => labelled[index]).map((item) => ({ repo, item })),
    );
    let next = 0;
    return labelled.map(
      (holds) => (holds ? evaluated[next++] : undefined) ?? Result.succeed(false),
    );
  });

/**
 * Evaluates a projected Item against its repository's active Loops and submits or revokes Runs.
 * Returns `if:` and prompt failures per Loop; fails on Run errors.
 */
export const evaluateItem = Effect.fn("PollingTriggers.evaluateItem")(function* (
  repository: ManagedRepo,
  resolved: ReadonlyArray<ResolvedLoop>,
  observed: ObservedItem,
) {
  const { projection: item, cycleGeneration } = observed;
  yield* Effect.annotateCurrentSpan({
    repository: repository.name,
    item: item.number,
  });
  const expressions = yield* ExpressionEngine;
  const config = yield* ConfigParser;
  const runs = yield* RunEngine;
  const loops = resolved.filter(({ loop }) => loop.trigger.on === item.source);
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
  if (item.source === "pr") {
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
    // A failed `if:` gives no answer about the match, so the Item's queued Runs stay as they are.
    if (Result.isFailure(matches)) {
      failures.push(
        LoopEvaluationFailure.make({
          loop: loop.name,
          stage: "if",
          expression: Option.some(matches.failure.source),
          errorTag: matches.failure._tag,
          message: matches.failure.message,
        }),
      );
      continue;
    }
    if (!matches.success) {
      yield* Effect.logDebug("Item did not match its loop trigger", {
        repository: repository.name,
        loop: loop.name,
        agent: agent.name,
        item: item.number,
      });
      const revoked = yield* runs.revoke(loop.name, item.itemKey, revokeScope);
      revokedRuns += revoked.length;
      if (revoked.length > 0) {
        yield* Effect.logInfo("Item stopped matching; revoked its unstarted runs", {
          repository: repository.name,
          loop: loop.name,
          agent: agent.name,
          item: item.number,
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
    const submission = yield* triggerSubmission(expressions, {
      dedupKey,
      cycleGeneration,
      itemKey: item.itemKey,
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
  stream: "issue" | "pr",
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

import { streamValues } from "../../stream-environment.ts";
import { CodeHost } from "@usine/executor";
import { workContext } from "../../credentials.ts";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { matchesLoop } from "@usine/config/project";
import { EffectRegistry } from "@usine/config/effect";
import { StreamCatalog } from "@usine/config/stream";
import { AttemptTask } from "@usine/core/attempt";
import type { CycleGeneration } from "@usine/core/cycle-budget";
import { DedupKey } from "@usine/core/event";
import type { FactoryDepth } from "@usine/core/factory-event";
import { isSourceItemKey, type ItemKey, type ItemRef } from "@usine/core/item";
import { GitHubItemKey } from "@usine/github/item";
import { jsonKey } from "@usine/core/json-key";
import { InvalidItemLabelsError, type RepositoryLabel } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import { type PluginName, StreamName } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { CycleBudgetReset, CycleBudgets } from "@usine/engine/cycle-budget";
import {
  type EnginePersistenceError,
  RunEngine,
  type RunEngineError,
  type SubmissionResult,
} from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import {
  RepositoryLabel as ProjectedLabel,
  RepositoryLabelProjection,
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "@usine/engine/repository-label-projection";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { PluginError } from "@usine/plugin";
import {
  type IntakeResult,
  LoopEvaluationFailure,
  type Observation,
  type PendingReset,
  type SubscribedLoop,
  type TriggerIntake,
  type TriggerSource,
} from "@usine/plugin/source";
import type { StreamDescriptor } from "@usine/plugin/stream";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { type ApprovalNotesFor, noApprovalNotes } from "../../approval.ts";
import {
  boardRepository,
  DEFAULT_BRANCH_REVISION,
  readBoardLanes,
  type ResolvedLoop,
  resolveTriggerLoop,
  submissionLogFields,
  triggerSubmission,
  resolveWorkRepository,
} from "../../trigger-submission.ts";
import { coreFailure, loopEvaluationFailed } from "../core-messages.ts";
import { SourceFailures } from "../source/failures.ts";
import { SourceStatus } from "../source/status.ts";
import { closeAsksOfClosedItems } from "./closed-item-asks.ts";
import { evaluateTrigger, type LabelsReader } from "./evaluation.ts";

/** The handlers of a source that the intake calls while it evaluates the source's observations. */
export interface SourceHandlers {
  readonly describe: (observation: Observation) => Option.Option<ItemRef>;
  readonly factoryDepth: (observation: Observation) => Effect.Effect<FactoryDepth>;
  readonly labels: TriggerSource["labels"];
  readonly approval: TriggerSource["approval"];
}

/** The loaded instance and its paused loops, from which `reconcile` reads a source's loops. */
export interface IntakeInstance {
  readonly instance: LoadedInstance;
  readonly paused: ReadonlySet<LoopName>;
}

/**
 * What an intake routes observations to: the loaded instance, its paused loops, and the loops
 * that `reconcile` subscribed on the source's streams.
 */
export interface IntakeSubscriptions extends IntakeInstance {
  /** Each unpaused loop on the source's streams, with its `key`, `backfill` and `since`. */
  readonly loops: ReadonlyArray<SubscribedLoop>;
}

/** The failures of an intake's reads and writes. */
type IntakeError = EnginePersistenceError | RunEngineError | PluginError;

/** What `gone` did about an item that no longer exists in its tool. */
interface GoneItem {
  readonly revokedRuns: number;
  /** Whether a stored projection of the item was marked gone. */
  readonly projectionMarkedGone: boolean;
}

/**
 * The intake of one plugin's source, with the core's own errors. `contract` is the same intake as
 * the plugin contract states it, which the plugin's source receives.
 */
export interface SourceIntake {
  readonly generation: (item: ItemKey) => Effect.Effect<CycleGeneration, EnginePersistenceError>;
  readonly observe: (observation: Observation) => Effect.Effect<IntakeResult, IntakeError>;
  readonly gone: (
    stream: StreamName,
    repository: Option.Option<RepositoryName>,
    item: ItemKey,
  ) => Effect.Effect<GoneItem, IntakeError>;
  readonly unsettled: (
    stream: StreamName,
    repository: Option.Option<RepositoryName>,
  ) => Effect.Effect<
    ReadonlyArray<Pick<ItemProjection, "itemKey" | "payload">>,
    EnginePersistenceError
  >;
  readonly resets: Effect.Effect<ReadonlyArray<PendingReset>, EnginePersistenceError>;
  readonly acknowledge: (
    resets: ReadonlyArray<PendingReset>,
  ) => Effect.Effect<void, EnginePersistenceError>;
  /**
   * Stores the labels that exist in `repository`. Beside the contract's labels, it takes the
   * labels of a stored catalog, whose color can be unknown, as a source that adds labels to a
   * catalog it didn't read again does.
   */
  readonly labelCatalog: (
    repository: RepositoryName,
    labels: ReadonlyArray<RepositoryLabel | ProjectedLabel>,
  ) => Effect.Effect<void, EnginePersistenceError>;
  /**
   * Records that a full read of `repository` finished, after closing the cycle-budget Asks of
   * its Items that the read found closed or gone. Fails, and records nothing, when the Asks can't
   * be read or closed.
   */
  readonly completed: (repository: RepositoryName) => Effect.Effect<void, EnginePersistenceError>;
  readonly signal: (repository: RepositoryName) => Effect.Effect<void>;
  /** This intake as a plugin's source sees it, where every failure is a `PluginError`. */
  readonly contract: TriggerIntake;
}

const isProjectedLabel = Schema.is(ProjectedLabel);

/** Returns the key of the source failure of `loop` on `item`. */
export const evaluationFailureKey = (loop: LoopName, item: ItemKey): string =>
  `evaluation:${loop}:${item}`;

/**
 * Returns the dedup key of `loop`'s Event for an observation: the loop, the observation's
 * fingerprint, and its cycle generation unless it is 0, so that keys and Run IDs from before
 * cycle budgets are kept and every reset opens a new Event.
 */
export const observationDedupKey = (
  loop: LoopName,
  { fingerprint, cycleGeneration }: Pick<Observation, "fingerprint" | "cycleGeneration">,
): DedupKey =>
  DedupKey.make(
    jsonKey([loop, ...fingerprint, ...(cycleGeneration === 0 ? [] : [cycleGeneration])]),
  );

/**
 * Returns the key that changes when `loop`'s trigger changes: its stream, work repository, `if`, `label`,
 * `without`, `backfill`, or settings.
 */
const triggerKey = ({ trigger, repository }: LoopFile): string =>
  jsonKey([
    trigger.on,
    ...Option.toArray(repository),
    trigger.if ?? null,
    trigger.label,
    trigger.without,
    trigger.backfill ?? null,
    trigger.settings,
  ]);

/** Returns `loop` as its source sees it, subscribed since `since`. */
export const subscribedLoop = (
  instance: LoadedInstance,
  loop: LoopFile,
  stream: StreamDescriptor,
  since: DateTime.Utc,
): SubscribedLoop => ({
  name: loop.name,
  stream: loop.trigger.on,
  settings: Option.getOrElse(
    Schema.decodeOption(stream.settings)(loop.trigger.settings),
    () => loop.trigger.settings,
  ),
  label: loop.trigger.label,
  without: loop.trigger.without,
  repositories: instance.config.repos
    .filter((repository) => matchesLoop(instance.config, loop, repository))
    .map(({ name }) => name),
  key: triggerKey(loop),
  backfill: loop.trigger.backfill ?? stream.backfill,
  since,
});

/** The evaluation failure the intake reported, with what clears it. */
interface ReportedFailure {
  readonly key: string;
  readonly loop: LoopName;
  readonly triggerKey: string;
  readonly item: ItemKey;
  readonly stage: LoopEvaluationFailure["stage"];
  /** The fingerprint of the observation that failed, so a repeat on the same state logs once. */
  readonly fingerprint: string;
}

const decodeGitHubItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** Names an item in a sentence: `#28` for an issue or pull request, else its repository. */
const itemReference = (item: ItemKey, repository: RepositoryName): string =>
  Option.match(decodeGitHubItemKey(item), {
    onSome: ([, , number]) => `#${number}`,
    onNone: () => `in ${repository}`,
  });

const failedPart = (failure: LoopEvaluationFailure): string =>
  failure.stage === "repository"
    ? "repository"
    : failure.stage === "labels"
      ? "reading the item's labels"
      : failure.stage === "if"
        ? "if:"
        : Option.match(failure.expression, {
            onNone: () => "prompt",
            onSome: (expression) => `prompt {{ ${expression} }}`,
          });

/** Returns the source failure of a loop that couldn't evaluate an item of `stream`. */
const evaluationSourceFailure = (
  stream: StreamDescriptor,
  repository: Option.Option<RepositoryName>,
  item: ItemKey,
  failure: LoopEvaluationFailure,
) =>
  coreFailure(
    loopEvaluationFailed,
    {
      loop: failure.loop,
      repository: Option.getOrElse(repository, () => ""),
      item,
      stream: stream.name,
      streamLabel: stream.label,
      stage: failure.stage,
      part: failedPart(failure),
      reference: Option.match(repository, {
        onNone: () => item,
        onSome: (repo) => itemReference(item, repo),
      }),
      expression: Option.getOrNull(failure.expression),
      errorTag: failure.errorTag,
      error: failure.message,
    },
    {
      key: evaluationFailureKey(failure.loop, item),
      repository: Option.getOrUndefined(repository),
      loop: failure.loop,
    },
  );

const toPluginError = (error: IntakeError): PluginError =>
  error._tag === "PluginError" ? error : PluginError.make({ message: error.message, cause: error });

const makeIntakes = Effect.gen(function* () {
  const budgets = yield* CycleBudgets;
  const catalog = yield* StreamCatalog;
  const registry = yield* EffectRegistry;
  const config = yield* ConfigParser;
  const expressions = yield* ExpressionEngine;
  const failures = yield* SourceFailures;
  const items = yield* ItemProjectionWriter;
  const projections = yield* ItemProjectionReader;
  const repositoryLabels = yield* RepositoryLabelProjectionReader;
  const repositoryLabelWriter = yield* RepositoryLabelProjectionWriter;
  const runs = yield* RunEngine;
  const status = yield* SourceStatus;
  const subscriptionStore = yield* LoopSubscriptions;
  // The evaluation failures the intake reported, by plugin and failure key.
  const reported = yield* Ref.make<ReadonlyMap<PluginName, ReadonlyMap<string, ReportedFailure>>>(
    new Map(),
  );
  const host = yield* CodeHost;
  const services = Context.make(StreamCatalog, catalog).pipe(
    Context.add(CodeHost, host),
    Context.add(EffectRegistry, registry),
    Context.add(ExpressionEngine, expressions),
    Context.add(RepositoryLabelProjectionReader, repositoryLabels),
  );

  const reportedOf = (plugin: PluginName) =>
    Ref.get(reported).pipe(Effect.map((byPlugin) => byPlugin.get(plugin) ?? new Map()));

  const forget = Effect.fn("TriggerIntake.forgetFailures")(function* (
    plugin: PluginName,
    cleared: ReadonlyArray<ReportedFailure>,
    reason: string,
  ) {
    if (cleared.length === 0) return;
    const keys = new Set(cleared.map(({ key }) => key));
    yield* Ref.update(reported, (byPlugin) =>
      new Map(byPlugin).set(
        plugin,
        new Map([...(byPlugin.get(plugin) ?? new Map())].filter(([key]) => !keys.has(key))),
      ),
    );
    yield* failures.clear(plugin, [...keys]);
    for (const failure of cleared) {
      yield* Effect.logInfo("Loop evaluation no longer fails on the Item", {
        plugin,
        loop: failure.loop,
        item: failure.item,
        stage: failure.stage,
        reason,
      });
    }
  });

  const remember = Effect.fn("TriggerIntake.reportFailure")(function* (
    plugin: PluginName,
    stream: StreamDescriptor,
    observation: Observation,
    loop: LoopFile,
    failure: LoopEvaluationFailure,
  ) {
    const fingerprint = jsonKey(observation.fingerprint);
    const sourceFailure = yield* evaluationSourceFailure(
      stream,
      observation.repository,
      observation.item,
      failure,
    );
    const previous = (yield* reportedOf(plugin)).get(sourceFailure.key);
    const fields = {
      plugin,
      repository: observation.repository,
      item: observation.item,
      loop: failure.loop,
      stage: failure.stage,
      expression: Option.getOrNull(failure.expression),
      errorTag: failure.errorTag,
      message: failure.message,
    };
    if (
      previous !== undefined &&
      previous.stage === failure.stage &&
      previous.fingerprint === fingerprint
    ) {
      yield* Effect.logDebug("Loop evaluation still fails on unchanged Item content", fields);
    } else {
      yield* Effect.logError(
        "Loop evaluation failed on an Item; its other Loops and the repository's other Items continue",
        fields,
      );
    }
    yield* Ref.update(reported, (byPlugin) =>
      new Map(byPlugin).set(
        plugin,
        new Map(byPlugin.get(plugin) ?? new Map()).set(sourceFailure.key, {
          key: sourceFailure.key,
          loop: loop.name,
          triggerKey: triggerKey(loop),
          item: observation.item,
          stage: failure.stage,
          fingerprint,
        }),
      ),
    );
    yield* failures.report(plugin, sourceFailure);
  });

  const reconcile = Effect.fn("TriggerIntakes.reconcile")(function* (
    plugin: PluginName,
    streams: ReadonlyArray<StreamName>,
    { instance, paused }: IntakeInstance,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin });
    const loops = new Map(instance.loops.map((loop) => [loop.name, loop]));
    const current = [...(yield* reportedOf(plugin)).values()];
    const removed = current.filter(({ loop }) => !loops.has(loop));
    const pausedLoops = current.filter(({ loop }) => paused.has(loop));
    const changed = current.filter(({ loop, triggerKey: key }) => {
      const loaded = loops.get(loop);
      return loaded !== undefined && !paused.has(loop) && triggerKey(loaded) !== key;
    });
    yield* forget(plugin, removed, "the loop was removed");
    yield* forget(plugin, pausedLoops, "the loop is paused");
    yield* forget(plugin, changed, "the loop's trigger changed");

    // A paused loop is recorded too, so that a trigger changed while it is paused doesn't move
    // `since` past its unpause.
    const onStreams = Arr.filterMap(instance.loops, (loop) =>
      streams.includes(loop.trigger.on)
        ? Option.match(catalog.get(loop.trigger.on), {
            onNone: () => Result.failVoid,
            onSome: (stream) => Result.succeed({ loop, stream }),
          })
        : Result.failVoid,
    );
    const recorded = yield* subscriptionStore.subscribe(
      onStreams.map(({ loop }) => ({ loop: loop.name, key: triggerKey(loop) })),
    );
    const since = new Map(recorded.map((subscription) => [subscription.loop, subscription.since]));
    const subscribed = Arr.filterMap(onStreams, ({ loop, stream }) => {
      const subscribedSince = since.get(loop.name);
      return paused.has(loop.name) || subscribedSince === undefined
        ? Result.failVoid
        : Result.succeed(subscribedLoop(instance, loop, stream, subscribedSince));
    });
    yield* Effect.logDebug("Read the subscribed loops of the source", {
      plugin,
      loops: subscribed.length,
      paused: onStreams.length - subscribed.length,
    });
    return { instance, paused, loops: subscribed } satisfies IntakeSubscriptions;
  });

  const descriptorOf = (stream: StreamName) =>
    Effect.fromOption(catalog.get(stream)).pipe(
      Effect.mapError(() => PluginError.make({ message: `${stream} isn't a registered stream` })),
    );

  const registeredRepository = (instance: LoadedInstance, repository: RepositoryName) =>
    Option.fromUndefinedOr(
      instance.config.repos.find(
        ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
      ),
    );

  /**
   * The subscribed loops on `stream` that select `repository`, restricted to `named` if given,
   * each with its subscription.
   */
  const routedLoops = (
    { instance, loops }: IntakeSubscriptions,
    stream: StreamName,
    repository: ManagedRepo | undefined,
    named: Option.Option<ReadonlyArray<LoopName>>,
  ) => {
    const subscribed = new Map(loops.map((loop) => [loop.name, loop]));
    return Arr.filterMap(instance.loops, (loop) => {
      const subscription = subscribed.get(loop.name);
      return subscription !== undefined &&
        loop.trigger.on === stream &&
        (repository === undefined || matchesLoop(instance.config, loop, repository)) &&
        Option.match(named, { onNone: () => true, onSome: (names) => names.includes(loop.name) })
        ? Result.succeed({ loop, subscription })
        : Result.failVoid;
    });
  };

  const make = (
    plugin: PluginName,
    handlers: SourceHandlers,
    subscriptions: IntakeSubscriptions,
  ): SourceIntake => {
    const checkKey = (item: ItemKey) =>
      isSourceItemKey(plugin, item)
        ? Effect.void
        : Effect.fail(
            PluginError.make({ message: `Expected an item key in the ${plugin} namespace` }),
          );

    const labelsReader: LabelsReader = (stream, payload) =>
      Option.match(handlers.labels, {
        onNone: () =>
          Effect.fail(
            InvalidItemLabelsError.make({
              message: `The source of ${stream} reads no labels`,
            }),
          ),
        onSome: (labels) => labels(stream, payload),
      });

    const approvalNotes = (loop: SubscribedLoop, payload: Schema.Json): ApprovalNotesFor =>
      Option.match(handlers.approval, {
        onNone: () => noApprovalNotes,
        onSome: (approval) => (policy) => approval(loop, policy, payload),
      });

    const upsertProjection = Effect.fn("TriggerIntake.upsertProjection")(function* (
      observation: Observation,
      changedAt: DateTime.Utc,
    ) {
      const projection = ItemProjection.make({
        itemKey: observation.item,
        repository: observation.repository,
        source: plugin,
        stream: observation.stream,
        ordinal: observation.ordinal,
        settledAt: observation.settledAt,
        contentHash: ItemContentHash.make(
          jsonKey([observation.fingerprint, DateTime.formatIso(changedAt)]),
        ),
        payload: observation.payload,
      });
      yield* items.upsert(projection);
      yield* Effect.logDebug("Stored the observed item's projection", {
        plugin,
        repository: observation.repository,
        item: observation.item,
        stream: observation.stream,
      });
    });

    /** Evaluates one loop on the observation: a failure, a revoke, or a submission. */
    const evaluateLoop = Effect.fn("TriggerIntake.evaluateLoop")(function* (
      observation: Observation,
      stream: StreamDescriptor & { readonly projectsItem: boolean },
      repository: ManagedRepo | undefined,
      { agent, loop }: ResolvedLoop,
      subscription: SubscribedLoop,
    ) {
      yield* Effect.annotateCurrentSpan({ loop: loop.name, agent: agent.name });
      const { payload } = observation;
      const fields = {
        plugin,
        repository: repository?.name,
        loop: loop.name,
        agent: agent.name,
        item: observation.item,
      };
      const matches = yield* Effect.result(
        evaluateTrigger(loop, repository, payload, labelsReader),
      );
      // Labels that don't decode or a failed `if:` give no answer about the match, so the Item's
      // queued Runs stay as they are.
      if (Result.isFailure(matches)) {
        const failure = matches.failure;
        return {
          _tag: "Failed",
          failure: LoopEvaluationFailure.make({
            loop: loop.name,
            ...(failure._tag === "InvalidItemLabelsError"
              ? { stage: "labels", expression: Option.none() }
              : { stage: "if", expression: Option.some(failure.source) }),
            errorTag: failure._tag,
            message: failure.message,
          }),
        } as const;
      }
      if (matches.success !== "matched") {
        if (!stream.projectsItem) {
          yield* Effect.logDebug("Observation did not match its loop trigger", {
            ...fields,
            reason: matches.success,
          });
          return { _tag: "Skipped" } as const;
        }
        yield* Effect.logInfo("Item did not match its loop trigger", {
          ...fields,
          reason: matches.success,
        });
        const revoked = yield* runs.revoke(loop.name, observation.item, observation.revokeScope);
        if (revoked.length > 0) {
          yield* Effect.logInfo("Item stopped matching; revoked its unstarted runs", {
            ...fields,
            reason: matches.success,
            runIds: revoked.join(", "),
          });
        }
        return { _tag: "Revoked", runs: revoked.length } as const;
      }
      const resolved = yield* Effect.result(
        resolveWorkRepository(
          expressions,
          subscriptions.instance.config,
          loop,
          repository,
          payload,
        ),
      );
      if (Result.isFailure(resolved)) return { _tag: "Failed", failure: resolved.failure } as const;
      const work = resolved.success;
      const context = { repo: yield* workContext(work), ...streamValues(loop.trigger.on, payload) };
      const rendered = yield* Effect.result(config.renderPrompt(loop, context));
      if (Result.isFailure(rendered)) {
        return {
          _tag: "Failed",
          failure: LoopEvaluationFailure.make({
            loop: loop.name,
            stage: "prompt",
            expression: rendered.failure.expression,
            errorTag: rendered.failure._tag,
            message: rendered.failure.message,
          }),
        } as const;
      }
      const revision =
        repository !== undefined &&
        canonicalRepositoryName(work.name) === canonicalRepositoryName(repository.name)
          ? Option.getOrElse(observation.revision, () => DEFAULT_BRANCH_REVISION)
          : DEFAULT_BRANCH_REVISION;
      const subject =
        stream.subject === "none" ? Option.none<ItemRef>() : handlers.describe(observation);
      const factoryDepth = yield* handlers.factoryDepth(observation);
      const submission = yield* triggerSubmission(expressions, {
        subject,
        factoryDepth,
        source: plugin,
        agent,
        loop,
        dedupKey: observationDedupKey(loop.name, observation),
        cycleGeneration: observation.cycleGeneration,
        itemKey: observation.item,
        lanes:
          stream.labels && repository !== undefined
            ? yield* readBoardLanes(boardRepository(subscriptions.instance.config, repository.name))
            : Option.none(),
        labels: stream.labels
          ? yield* labelsReader(stream.name, payload).pipe(
              Effect.tapError((error) =>
                Effect.logWarning("Could not read the item's labels; its run gets no lane", {
                  ...fields,
                  stream: stream.name,
                  message: error.message,
                }),
              ),
              Effect.option,
            )
          : Option.none(),
        stream,
        approvalNotes: approvalNotes(subscription, payload),
        payload,
        receivedAt: yield* DateTime.now,
        repository: work,
        revision,
        task: AttemptTask.make(rendered.success),
      });
      const submitted = yield* runs.submit(submission);
      yield* Effect.logInfo("Submitted matching item state", {
        ...fields,
        fingerprint: jsonKey(observation.fingerprint),
        revision,
        result: submitted._tag,
        ...submissionLogFields(submitted),
      });
      return { _tag: "Submitted", result: submitted } as const;
    });

    const observe = Effect.fn("TriggerIntake.observe")(function* (observation: Observation) {
      yield* Effect.annotateCurrentSpan({
        plugin,
        stream: observation.stream,
        repository: observation.repository,
        item: observation.item,
      });
      const stream = yield* descriptorOf(observation.stream);
      if (stream.owner !== plugin)
        return yield* PluginError.make({ message: `${plugin} cannot observe ${stream.name}` });
      if (stream.ownsKey) yield* checkKey(observation.item);
      if (!Schema.is(Schema.Int)(observation.ordinal))
        return yield* PluginError.make({
          message: `Observation on ${stream.name} needs an integer ordinal`,
        });
      if ((stream.repository === "source") !== Option.isSome(observation.repository))
        return yield* PluginError.make({
          message: `Observation on ${stream.name} has the wrong repository scope`,
        });
      if (stream.subject === "item") {
        if (Option.isNone(observation.changedAt)) {
          return yield* PluginError.make({
            message: `The observation of ${observation.item} on ${observation.stream} has no changedAt, which every item stream needs`,
          });
        }
        if (stream.projectsItem) yield* upsertProjection(observation, observation.changedAt.value);
      }
      const empty: IntakeResult = { submissions: [], revokedRuns: 0, failures: [] };
      const repository = Option.flatMap(observation.repository, (name) =>
        registeredRepository(subscriptions.instance, name),
      );
      if (Option.isSome(observation.repository) && Option.isNone(repository)) {
        yield* Effect.logInfo("Observation of an unregistered repository; no loop evaluates it", {
          plugin,
          repository: observation.repository,
          item: observation.item,
        });
        return empty;
      }
      const loops = routedLoops(
        subscriptions,
        observation.stream,
        Option.getOrUndefined(repository),
        observation.loops,
      );
      if (loops.length === 0) {
        yield* Effect.logDebug("Item observed without any matching repository Loop", {
          plugin,
          repository: observation.repository,
          item: observation.item,
          stream: observation.stream,
        });
        return empty;
      }
      const submissions: Array<SubmissionResult> = [];
      const evaluationFailures: Array<LoopEvaluationFailure> = [];
      const recovered: Array<ReportedFailure> = [];
      const previous = yield* reportedOf(plugin);
      let revokedRuns = 0;
      for (const { loop, subscription } of loops) {
        if (
          !subscription.backfill &&
          Option.isSome(observation.changedAt) &&
          DateTime.isLessThan(observation.changedAt.value, subscription.since)
        ) {
          // The item hasn't changed since the loop became subscribed, and the loop doesn't
          // backfill: it evaluates the item when the item next changes.
          yield* Effect.logInfo("Item last changed before its loop was subscribed; skipped", {
            plugin,
            repository: observation.repository,
            loop: loop.name,
            item: observation.item,
            changedAt: DateTime.formatIso(observation.changedAt.value),
            since: DateTime.formatIso(subscription.since),
          });
          continue;
        }
        const resolved = yield* Effect.result(resolveTriggerLoop(subscriptions.instance, loop));
        if (Result.isFailure(resolved)) {
          yield* Effect.logWarning("Loaded loop lost its rostered Agent; it skips the item", {
            plugin,
            loop: loop.name,
            agent: resolved.failure.agent,
            item: observation.item,
          });
          continue;
        }
        const outcome = yield* evaluateLoop(
          observation,
          stream,
          Option.getOrUndefined(repository),
          resolved.success,
          subscription,
        );
        if (outcome._tag === "Failed") {
          evaluationFailures.push(outcome.failure);
          yield* remember(plugin, stream, observation, loop, outcome.failure);
          continue;
        }
        const reportedFailure = previous.get(evaluationFailureKey(loop.name, observation.item));
        if (reportedFailure !== undefined) recovered.push(reportedFailure);
        if (outcome._tag === "Revoked") revokedRuns += outcome.runs;
        if (outcome._tag === "Submitted") submissions.push(outcome.result);
      }
      yield* forget(plugin, recovered, "the loop evaluated the item");
      return { submissions, revokedRuns, failures: evaluationFailures } satisfies IntakeResult;
    }, Effect.provideContext(services));

    const gone = Effect.fn("TriggerIntake.gone")(function* (
      streamName: StreamName,
      repositoryName: Option.Option<RepositoryName>,
      item: ItemKey,
    ) {
      yield* Effect.annotateCurrentSpan({
        plugin,
        stream: streamName,
        repository: repositoryName,
        item,
      });
      const stream = yield* descriptorOf(streamName);
      yield* checkKey(item);
      const repository = Option.flatMap(repositoryName, (name) =>
        registeredRepository(subscriptions.instance, name),
      );
      let revokedRuns = 0;
      if (
        (Option.isSome(repository) || stream.repository === "none") &&
        stream.subject === "item"
      ) {
        for (const { loop } of routedLoops(
          subscriptions,
          streamName,
          Option.getOrUndefined(repository),
          Option.none(),
        )) {
          const revoked = yield* runs.revoke(loop.name, item);
          revokedRuns += revoked.length;
          if (revoked.length > 0) {
            yield* Effect.logInfo("Item is gone from its tool; revoked its unstarted runs", {
              plugin,
              repository: repositoryName,
              loop: loop.name,
              item,
              runIds: revoked.join(", "),
            });
          }
        }
      }
      const goneAt = yield* DateTime.now;
      const projectionMarkedGone =
        stream.subject === "item" ? yield* items.markGone(item, goneAt) : false;
      yield* forget(
        plugin,
        [...(yield* reportedOf(plugin)).values()].filter((failure) => failure.item === item),
        "the item is gone",
      );
      return { revokedRuns, projectionMarkedGone } satisfies GoneItem;
    });

    const previous = Effect.fn("TriggerIntake.previous")(function* (item: ItemKey) {
      yield* Effect.annotateCurrentSpan({ plugin, item });
      yield* checkKey(item);
      const projection = yield* projections.get(item);
      return Option.map(
        Option.filter(projection, (row) => row.source === plugin),
        (row) => row.payload,
      );
    });

    const unsettled = Effect.fn("TriggerIntake.unsettled")(function* (
      stream: StreamName,
      repository: Option.Option<RepositoryName>,
    ) {
      yield* Effect.annotateCurrentSpan({ plugin, stream, repository });
      return yield* projections.unsettled(plugin, stream, repository);
    });

    const resets = Effect.gen(function* () {
      const registered = new Set(
        subscriptions.instance.config.repos.map(({ name }) => canonicalRepositoryName(name)),
      );
      // A reset is handed to the source, or acknowledged for a repository that is no longer
      // registered, once the core's CI reconcile has seen it, so that the CI fixes it replayed are
      // admitted first.
      const pending = (yield* budgets.pendingResets).filter((reset) => reset.source === plugin);
      const unseen = pending.filter(({ ciSeen }) => !ciSeen);
      if (unseen.length > 0) {
        yield* Effect.logInfo("Cycle budget resets wait for the CI reconcile", {
          plugin,
          itemKeys: unseen.map(({ itemKey }) => itemKey).join(", "),
        });
      }
      const resets: Array<PendingReset> = [];
      for (const reset of pending) {
        if (!reset.ciSeen) continue;
        const projection = yield* projections.get(reset.itemKey);
        const repository = Option.flatMap(projection, (item) => item.repository);
        if (
          Option.isSome(repository) &&
          !registered.has(canonicalRepositoryName(repository.value))
        ) {
          yield* Effect.logInfo("Acknowledging reset for an unregistered repository", {
            plugin,
            repository: repository.value,
            item: reset.itemKey,
          });
          yield* budgets.acknowledgeReset(reset).pipe(
            Effect.tapError((error) =>
              Effect.logWarning(
                "Could not acknowledge an unregistered repository's reset. The next read retries",
                { plugin, item: reset.itemKey, errorTag: error._tag, message: error.message },
              ),
            ),
            Effect.ignore,
          );
          continue;
        }
        resets.push({
          item: reset.itemKey,
          repository,
          generation: reset.generation,
          stored: Option.map(projection, ({ stream, payload }) => ({ stream, payload })),
        });
      }
      return resets;
    }).pipe(Effect.withSpan("TriggerIntake.resets", { attributes: { plugin } }));

    const acknowledge = Effect.fn("TriggerIntake.acknowledge")(function* (
      acknowledged: ReadonlyArray<PendingReset>,
    ) {
      yield* Effect.annotateCurrentSpan({ plugin, resets: acknowledged.length });
      yield* Effect.forEach(
        acknowledged,
        ({ item, generation }) =>
          // The intake hands out only resets that the CI reconcile has seen; the store leaves an
          // unseen one pending.
          budgets.acknowledgeReset(
            CycleBudgetReset.make({ itemKey: item, source: plugin, generation, ciSeen: true }),
          ),
        { discard: true },
      );
    });

    const labelCatalog = Effect.fn("TriggerIntake.labelCatalog")(function* (
      repository: RepositoryName,
      labels: ReadonlyArray<RepositoryLabel | ProjectedLabel>,
    ) {
      yield* Effect.annotateCurrentSpan({ plugin, repository, labels: labels.length });
      yield* repositoryLabelWriter.replace(
        RepositoryLabelProjection.make({
          repository,
          labels: labels.map((label) =>
            isProjectedLabel(label)
              ? label
              : ProjectedLabel.make({
                  name: label.name,
                  color: Option.some(label.color),
                  description: label.description,
                }),
          ),
        }),
      );
    });

    const generation = (item: ItemKey) => budgets.generation(item);
    // Runs after the source's read stored its projections and gone marks, so that an Item closed
    // in this read closes its Ask.
    const completed = Effect.fn("TriggerIntake.completed")(function* (repository: RepositoryName) {
      yield* Effect.annotateCurrentSpan({ plugin, repository });
      yield* closeAsksOfClosedItems(repository).pipe(
        Effect.provideService(CycleBudgets, budgets),
        Effect.provideService(ItemProjectionReader, projections),
      );
      yield* status.completed(plugin, repository);
    });
    const signal = (repository: RepositoryName) => status.signal(plugin, repository);

    return {
      generation,
      observe,
      gone,
      unsettled,
      resets,
      acknowledge,
      labelCatalog,
      completed,
      signal,
      contract: {
        generation: (item) => generation(item).pipe(Effect.mapError(toPluginError)),
        observe: (observation) => observe(observation).pipe(Effect.mapError(toPluginError)),
        gone: (stream, repository, item) =>
          gone(stream, repository, item).pipe(Effect.asVoid, Effect.mapError(toPluginError)),
        previous: (item) => previous(item).pipe(Effect.mapError(toPluginError)),
        unsettled: (stream, repository) =>
          unsettled(stream, repository).pipe(Effect.mapError(toPluginError)),
        resets: resets.pipe(Effect.mapError(toPluginError)),
        acknowledge: (pending) => acknowledge(pending).pipe(Effect.mapError(toPluginError)),
        labelCatalog: (repository, labels) =>
          labelCatalog(repository, labels).pipe(Effect.mapError(toPluginError)),
        completed: (repository) =>
          completed(repository).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Could not close the Asks of the repository's closed Items; the next full read retries",
                { plugin, repository, errorTag: error._tag, message: error.message },
              ),
            ),
          ),
        signal,
      },
    };
  };

  return { make, reconcile };
});

/**
 * Where the sources hand what they observe: the core evaluates each observation for its loops,
 * submits the matches, and reports the loops that can't evaluate an item as failures of the
 * observing plugin.
 */
export class TriggerIntakes extends Context.Service<
  TriggerIntakes,
  {
    /**
     * Returns the intake of `plugin`'s source, which calls `handlers` and routes each observation
     * to the loops of `subscriptions` on its stream that select its repository. A loop whose
     * `backfill` is false skips an observation whose `changedAt` is before its `since`.
     */
    readonly make: (
      plugin: PluginName,
      handlers: SourceHandlers,
      subscriptions: IntakeSubscriptions,
    ) => SourceIntake;
    /**
     * Clears the evaluation failures of `plugin` whose loop `loaded` no longer has, has paused, or
     * has with another trigger, records the subscription of each loop on `streams`, the streams of
     * `plugin`'s source, and returns the subscriptions that its intake routes to.
     */
    readonly reconcile: (
      plugin: PluginName,
      streams: ReadonlyArray<StreamName>,
      loaded: IntakeInstance,
    ) => Effect.Effect<IntakeSubscriptions, EnginePersistenceError>;
  }
>()("@usine/orchestrator/plugins/intake/intake/TriggerIntakes") {
  static readonly layer = Layer.effect(TriggerIntakes, makeIntakes);
}

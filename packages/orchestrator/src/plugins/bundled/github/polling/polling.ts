import { jsonKey } from "@usine/core/json-key";
import { ChangeBus } from "@usine/core/changes";
import { CiMonitor } from "../../../../ci.ts";
import { GitHubAccess } from "../../../../github-access/github-access.ts";
import type { DeclaredLabel } from "@usine/config/label";
import type { LoadedInstance } from "@usine/config/instance";
import type { ManagedRepo } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { labelsForRepository, matchesLoop } from "@usine/config/project";
import { STREAM_ALIASES, StreamCatalog } from "@usine/config/stream";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { CursorKey } from "@usine/core/cursor";
import { PluginCursors, PluginFailures } from "@usine/plugin/host";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine, type EnginePersistenceError } from "@usine/engine/engine";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "@usine/engine/repository-label-projection";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import {
  BaseRefHead,
  ChangedPullRequest,
  type ChangedItem,
  EntityTag,
  PollCursor,
  GitHubPolling,
} from "@usine/github/polling";
import {
  type Brand,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Equal,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { LabelReconciler } from "../../../../label-reconciler.ts";
import { reloadedFrom, type WatchedInstance } from "../../../../reloads.ts";
import {
  boardRepository,
  type ResolvedLoop,
  resolveTriggerLoops,
} from "../../../../trigger-submission.ts";
import {
  type InterruptedRepositoryCycle,
  latestPollAt,
  PollCycle,
  RepositoryPoll,
  type RepositoryCycle,
  repositoryFailureLogFields,
} from "./cycle.ts";
import type { PollFailureStreak } from "./failure-streaks.ts";
import { pollAll } from "./poll-all.ts";
import { changedItem, FailingItem } from "./evaluation-failures.ts";
import { closeAsksOfClosedItems } from "./closed-item-asks.ts";
import { evaluateChangedItem } from "./item-cycle.ts";
import { observeChangedItem, synchronizeLabels } from "./repository-sync.ts";
import { acknowledgeResets, planResetRefresh } from "./reset-refresh.ts";
import { retryUnfetchedItems, UnfetchedItem } from "./unfetched-items.ts";
import { ItemHints, type ItemHint } from "./hints.ts";
import { checkOpenIssues, NO_OPEN_ISSUE_CHECK, OPEN_ISSUE_CHECK_INTERVAL } from "./open-issues.ts";
import { OpenPullRequest, openPullRequest, openPullRequestRefresh } from "./open-pull-requests.ts";
import { GitHubIdentity } from "@usine/github/identity";
import type { LoopFile } from "@usine/config/loop";
import type { LoopName } from "@usine/core/loop";
import { gitHubHandlers, gitHubPluginName, gitHubSourceStreams } from "../source.ts";
import { githubStreams } from "../streams.ts";
import { pollCycleReports } from "../failures.ts";
import { GitHubPollReports } from "../reports.ts";
import { type SourceIntake, TriggerIntakes } from "../../../intake/intake.ts";
import type { PendingReset } from "@usine/plugin/source";

const ITEM_CONCURRENCY = 4;

const WatchKey = Schema.NonEmptyString.pipe(Schema.brand("GitHubPollWatchKey"));
type WatchKey = typeof WatchKey.Type;

class StoredPollCursor extends Schema.Class<
  StoredPollCursor,
  Brand.Brand<"@usine/orchestrator/polling/polling/StoredPollCursor">
>("@usine/orchestrator/StoredPollCursor")({
  boardVersion: Schema.Literal(5),
  openPullRequests: Schema.Array(OpenPullRequest),
  // A cursor written before polling recorded base branch heads has none, so every base branch
  // counts as moved on its first poll.
  baseRefHeads: Schema.Array(BaseRefHead).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  cursor: PollCursor,
  labelEntityTag: Schema.OptionFromNullOr(EntityTag),
  watches: Schema.Array(WatchKey).check(Schema.isUnique()),
  failingItems: Schema.Array(FailingItem).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  unfetchedItems: Schema.Array(UnfetchedItem).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
}) {}

interface WatchedRepository {
  readonly repository: ManagedRepo;
  /** The repository with its Project's lanes, or `None` if no Project has it. */
  readonly board: Option.Option<ManagedRepo>;
  readonly declaredLabels: ReadonlyArray<DeclaredLabel>;
  readonly loops: ReadonlyArray<ResolvedLoop>;
  readonly watches: ReadonlyArray<WatchKey>;
  /** Where the cycle hands the repository's items. */
  readonly intake: SourceIntake;
  /** The pending cycle-budget resets that the intake gave the cycle, or why it couldn't. */
  readonly resets: Result.Result<ReadonlyArray<PendingReset>, EnginePersistenceError>;
}

/** The repositories whose recorded failing Items were fetched again for one instance. */
interface FailingItemRetries {
  readonly instance: Option.Option<LoadedInstance>;
  readonly repositories: ReadonlySet<CursorKey>;
}

/** The key of a repository's cursor among the plugin's cursors, `plugin:github:poll:<repository>`. */
const cursorKey = (repository: ManagedRepo): CursorKey =>
  CursorKey.make(`poll:${canonicalRepositoryName(repository.name)}`);

/** The names that earlier versions gave the GitHub streams, by their current name. */
const earlierStreamNames = new Map([...STREAM_ALIASES].map(([earlier, name]) => [name, earlier]));

// A trigger without labels keeps the key of a trigger written before `label` and `without`, one
// without `backfill` the key of a trigger written before it, and a stream keeps its earlier name,
// so that none of these changes re-polls a repository. Setting or changing `backfill` re-polls
// it, so a loop that turns backfill on reads the items that already exist.
const watchKey = ({ loop: { name, trigger } }: ResolvedLoop): WatchKey => {
  const { label, without, backfill } = trigger;
  const labels = label.length === 0 && without.length === 0 ? [] : [label, without];
  const backfills = backfill === undefined ? [] : [{ backfill }];
  const stream = earlierStreamNames.get(trigger.on) ?? trigger.on;
  return WatchKey.make(jsonKey([name, stream, trigger.if ?? null, ...labels, ...backfills]));
};

/** Whether `loop` is on a stream of the GitHub source. */
const onGitHubStream = (loop: LoopFile): boolean =>
  githubStreams.some(({ name }) => name === loop.trigger.on);

const watchedRepositories = (
  instance: LoadedInstance,
  resolved: ReadonlyArray<ResolvedLoop>,
  intake: SourceIntake,
  resets: WatchedRepository["resets"],
): ReadonlyArray<WatchedRepository> =>
  instance.config.repos.map((repository) => {
    const loops = resolved.filter(
      ({ loop }) => onGitHubStream(loop) && matchesLoop(instance.config, loop, repository),
    );
    return {
      repository,
      board: boardRepository(instance.config, repository.name),
      declaredLabels: labelsForRepository(instance.config, repository.name),
      loops,
      watches: loops.map(watchKey).sort(),
      intake,
      resets,
    };
  });

const sameWatches = (left: ReadonlyArray<WatchKey>, right: ReadonlyArray<WatchKey>): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** The reason a wait between cycles ends. */
type PollWake =
  | { readonly _tag: "Due" }
  | { readonly _tag: "Hint"; readonly hint: ItemHint }
  | { readonly _tag: "Reloaded"; readonly instance: LoadedInstance };

/** Keeps managed repositories' Boards current and evaluates their active Loops against changed Items. */
export class PollingTriggers extends Context.Service<
  PollingTriggers,
  {
    /**
     * Polls every managed repository and evaluates its Loops against changed Items. Reports
     * repository failures without stopping the others; fails only if Loop runtime state can't be
     * read.
     */
    readonly poll: (instance: LoadedInstance) => Effect.Effect<PollCycle, EnginePersistenceError>;
    /**
     * Requests a repository or item fetch, keeping the writer's request backoff. Duplicate
     * hints coalesce, and polling repairs lost ones.
     */
    readonly hint: (
      repository: RepositoryName,
      item?: ChangedItem,
      backoffUntil?: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<void>;
    /**
     * Runs cycles at the configured interval and processes self-write hints, respecting GitHub
     * request backoff. An accepted reload starts the next cycle immediately, unless GitHub asked to
     * wait longer.
     */
    readonly run: (instances: WatchedInstance) => Effect.Effect<never>;
    /**
     * The last completed cycle with its isolated failures, or `None` before the first cycle
     * completes.
     */
    readonly latest: Effect.Effect<Option.Option<PollCycle>>;
    /** The last received hint in this process, including coalesced or dropped hints. */
    readonly lastHint: Effect.Effect<Option.Option<DateTime.Utc>>;
  }
>()("@usine/orchestrator/plugins/bundled/github/polling/polling/PollingTriggers") {
  /**
   * Provides polling, hint handling, and trigger submission using the supplied GitHub and engine
   * services.
   */
  static readonly layer = Layer.effect(
    PollingTriggers,
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const ci = yield* CiMonitor;
      const cursors = yield* PluginCursors;
      const failures = yield* PluginFailures;
      const reports = yield* GitHubPollReports;
      const github = yield* GitHubPolling;
      const loops = yield* LoopControl;
      const identity = yield* GitHubIdentity;
      const intakes = yield* TriggerIntakes;
      // Without a GitHub App, as with a personal identity, there is no access check to request.
      const accessMonitor = yield* Effect.serviceOption(GitHubAccess);
      const refused = Option.match(accessMonitor, {
        onNone: () => Effect.void,
        onSome: ({ hint }) => hint,
      });
      // Starts from the reports' cycle, so that a restarted source keeps the token failure's start.
      const latest = yield* Effect.flatMap(reports.latest, Ref.make);
      // Kept across cycles, so a repository whose poll fails keeps its last completion time.
      const completedPolls = yield* Ref.make<ReadonlyMap<string, RepositoryPoll>>(new Map());
      const failureStreaks = yield* Ref.make<ReadonlyMap<string, PollFailureStreak>>(new Map());
      const hints = yield* ItemHints;
      const ownership = yield* Semaphore.make(1);
      // A failing Item is fetched again only on its repository's first completed cycle in a process
      // or after a reload.
      const retriedFailingItems = yield* Ref.make<FailingItemRetries>({
        instance: Option.none(),
        repositories: new Set(),
      });
      // When each repository's open issues were last successfully checked against GitHub.
      const openIssueChecks = yield* Ref.make<ReadonlyMap<CursorKey, number>>(new Map());

      /**
       * Returns the intake of this cycle, which routes items to the loops of `instance` that
       * aren't `paused`, after clearing the failures of the loops it no longer evaluates.
       */
      const openIntake = Effect.fn("PollingTriggers.openIntake")(function* (
        instance: LoadedInstance,
        paused: ReadonlySet<LoopName>,
      ) {
        const subscriptions = yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, {
          instance,
          paused,
        });
        return intakes.make(gitHubPluginName, gitHubHandlers(identity.kind), subscriptions);
      });

      /** Reads the pending resets once for a cycle; a failure fails each repository's cycle. */
      const readResets = (intake: SourceIntake) =>
        intake.resets.pipe(
          Effect.tapError((error) =>
            Effect.logWarning(
              "Could not read the pending cycle budget resets; the repositories' cycles fail and the next poll retries",
              { errorTag: error._tag, message: error.message },
            ),
          ),
          Effect.result,
        );

      const emptyCursor = (watches: ReadonlyArray<WatchKey>) =>
        StoredPollCursor.make({
          boardVersion: 5,
          openPullRequests: [],
          baseRefHeads: [],
          cursor: PollCursor.empty,
          labelEntityTag: Option.none(),
          watches,
          failingItems: [],
          unfetchedItems: [],
        });

      const readCursor = Effect.fn("PollingTriggers.readCursor")(function* (
        watched: WatchedRepository,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository.name });
        const stored = yield* cursors.read(cursorKey(watched.repository), StoredPollCursor);
        if (Option.isNone(stored)) return emptyCursor(watched.watches);
        if (!sameWatches(stored.value.watches, watched.watches)) {
          yield* Effect.logInfo("Watched loops changed; re-polling the repository from scratch", {
            repository: watched.repository.name,
            previousWatches: stored.value.watches.length,
            currentWatches: watched.watches.length,
          });
          return emptyCursor(watched.watches);
        }
        return stored.value;
      });

      const writeCursor = Effect.fn("PollingTriggers.writeCursor")(function* (
        watched: WatchedRepository,
        cursor: StoredPollCursor,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository.name });
        yield* cursors.write(cursorKey(watched.repository), StoredPollCursor, cursor);
      });

      /** Checks open issues unless the last successful check started less than 10 minutes ago. */
      const checkOpenIssuesWhenDue = Effect.fn("PollingTriggers.checkOpenIssuesWhenDue")(function* (
        watched: WatchedRepository,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository.name });
        const key = cursorKey(watched.repository);
        const now = yield* Clock.currentTimeMillis;

        const lastCheck = (yield* Ref.get(openIssueChecks)).get(key);
        if (
          lastCheck !== undefined &&
          now - lastCheck < Duration.toMillis(OPEN_ISSUE_CHECK_INTERVAL)
        ) {
          yield* Effect.logDebug("Open issues were checked less than 10 minutes ago; skipped", {
            repository: watched.repository.name,
            lastCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(lastCheck)),
          });
          return NO_OPEN_ISSUE_CHECK;
        }
        const checked = yield* checkOpenIssues(watched.intake, watched.repository);
        if (checked.failures.length === 0 && Option.isNone(checked.nextPollAt)) {
          yield* Ref.update(openIssueChecks, (checks) => new Map(checks).set(key, now));
        } else {
          yield* Effect.logInfo("Open-issue check remains due for the next poll cycle", {
            repository: watched.repository.name,
            failures: checked.failures.length,
            rateLimited: Option.isSome(checked.nextPollAt),
          });
        }
        return checked;
      });

      const pollRepository = Effect.fn("PollingTriggers.pollRepository")(function* (
        watched: WatchedRepository,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository.name });
        const pendingResets = yield* Effect.fromResult(watched.resets);
        const resetRefresh = yield* planResetRefresh(watched.repository.name, pendingResets);
        const stored =
          resetRefresh._tag === "FromScratch"
            ? emptyCursor(watched.watches)
            : yield* readCursor(watched);
        const preflight = yield* synchronizeLabels(
          watched.intake,
          watched.repository.name,
          watched.declaredLabels,
          stored.labelEntityTag,
        );
        yield* hints.defer(preflight.nextPollAt);
        return yield* Effect.gen(function* () {
          // Label creation finishes before change detection and Item evaluation
          // begin, including on the first cycle after `usine up`.
          const detected = yield* github.changes(watched.repository.name, stored.cursor);
          yield* hints.defer(detected.backoffUntil);

          const retrying = (yield* Ref.get(retriedFailingItems)).repositories.has(
            cursorKey(watched.repository),
          )
            ? []
            : stored.failingItems;
          // Items fetched whatever detection reports: those a GitHub server error deferred in the
          // last cycle, and those a cycle-budget reset names.
          const targeted = [
            ...(yield* retryUnfetchedItems(watched.repository.name, stored.unfetchedItems)),
            ...resetRefresh.items,
          ];
          const detectedItems = detected._tag === "RepositoryChanges" ? detected.items : [];
          const detectedNumbers = new Set(detectedItems.map(({ number }) => number));
          // Mergeability changes when the base branch moves, without an updated_at or ETag change
          // on the pull request, so open pull requests stay in the cursor.
          const refresh = yield* openPullRequestRefresh(
            watched.repository.name,
            stored.openPullRequests,
            stored.baseRefHeads,
            new Set([
              ...detectedNumbers,
              ...[...retrying, ...targeted].map(({ number }) => number),
            ]),
          );
          const items = new Map<number, ChangedItem>([
            ...retrying.map((failing) => [failing.number, changedItem(failing)] as const),
            ...targeted.map((item) => [item.number, item] as const),
            ...refresh.refreshed.map(
              ({ number, updatedAt }) =>
                [number, ChangedPullRequest.make({ number, updatedAt })] as const,
            ),
          ]);
          for (const item of detectedItems) items.set(item.number, item);
          if (detected._tag === "RepositoryChanges") {
            yield* Effect.logInfo("Repository changed", {
              repository: watched.repository.name,
              changedItems: detected.items.length,
              backlog: detected.backlog,
            });
          }
          // Items fetched only because the cursor or a reset kept them: refreshed open pull
          // requests, Items whose Loops failed before this process or instance, and targeted Items.
          const cursorOnly = new Set(
            [...refresh.refreshed, ...retrying, ...targeted]
              .map(({ number }) => number)
              .filter((number) => !detectedNumbers.has(number)),
          );
          if (retrying.length > 0) {
            yield* Effect.logInfo(
              "Evaluating Items whose Loops failed before this process started or the instance was reloaded",
              {
                repository: watched.repository.name,
                items: retrying.map(({ number }) => number).join(", "),
              },
            );
          }
          const nextPollAt = latestPollAt([detected.nextPollAt, preflight.nextPollAt]);
          yield* Effect.logDebug("Refreshing detected Items and open pull requests", {
            repository: watched.repository.name,
            detection: detected._tag,
            openPullRequests: stored.openPullRequests.length,
            refreshedPullRequests: refresh.refreshed.length,
            items: items.size,
          });
          const evaluations = yield* Effect.forEach(
            items.values(),
            (item) =>
              evaluateChangedItem(watched.intake, watched.repository, item, {
                cursorOnly: cursorOnly.has(item.number),
                openPullRequest: stored.openPullRequests.some(
                  ({ number }) => number === item.number,
                ),
              }),
            { concurrency: ITEM_CONCURRENCY },
          );
          const observed = evaluations.flatMap((evaluation) =>
            evaluation._tag === "Evaluated" ? [evaluation] : [],
          );
          const unfetchedItems = evaluations
            .flatMap((evaluation) =>
              evaluation._tag === "Unfetched" ? [evaluation.unfetched] : [],
            )
            .sort((left, right) => left.number - right.number);
          const unfetchedNumbers = new Set<number>(unfetchedItems.map(({ number }) => number));
          const evaluated = (number: number) => items.has(number) && !unfetchedNumbers.has(number);
          const missingRevokedRuns = evaluations.reduce(
            (sum, evaluation) => sum + (evaluation._tag === "Missing" ? evaluation.revokedRuns : 0),
            0,
          );
          const itemCycles = observed.map(({ cycle }) => cycle);
          const openIssueCheck = yield* checkOpenIssuesWhenDue(watched);
          yield* hints.defer(openIssueCheck.nextPollAt);
          // Runs after this cycle's projections and gone marks, so an Item closed now closes its Ask.
          yield* closeAsksOfClosedItems(watched.repository.name);
          // An Item the cycle did not evaluate keeps its recorded failures.
          const failingItems = [
            ...stored.failingItems.filter(({ number }) => !evaluated(number)),
            ...observed.flatMap(({ failing }) => Option.toArray(failing)),
          ].sort((left, right) => left.number - right.number);
          // An open pull request the cycle did not evaluate keeps its entry.
          const openPullRequests = [
            ...stored.openPullRequests.filter(({ number }) => !evaluated(number)),
            ...observed.flatMap(({ item, snapshot }) =>
              Option.toArray(openPullRequest(item, snapshot)),
            ),
          ];
          const baseRefHeads = refresh.baseRefHeads.filter(({ baseRefName }) =>
            openPullRequests.some((pullRequest) =>
              Option.contains(pullRequest.baseRefName, baseRefName),
            ),
          );
          const nextCursor = StoredPollCursor.make({
            boardVersion: 5,
            cursor: detected.cursor,
            labelEntityTag: preflight.labelEntityTag,
            watches: watched.watches,
            openPullRequests,
            baseRefHeads,
            failingItems,
            unfetchedItems,
          });
          // Advancing the cursor is the commit point: every changed Item was fetched, evaluated,
          // and submitted or revoked, or kept for the next cycle after a GitHub server error. After
          // a failure, the old cursor stays so the next cycle polls again.
          if (
            detected._tag === "RepositoryChanges" ||
            items.size > 0 ||
            preflight.entityTagChanged ||
            !Equal.equals(baseRefHeads, stored.baseRefHeads)
          ) {
            yield* writeCursor(watched, nextCursor);
          }
          yield* Ref.update(retriedFailingItems, (retried) => ({
            ...retried,
            repositories: new Set([...retried.repositories, cursorKey(watched.repository)]),
          }));
          yield* acknowledgeResets(
            watched.intake,
            watched.repository.name,
            resetRefresh.resets,
            unfetchedItems,
          );
          yield* watched.intake.completed(watched.repository.name);
          return {
            // Refreshed open PRs are observed, not reported as changed by
            // GitHub; counting them would make every idle poll look busy.
            changedItems: detected._tag === "RepositoryChanges" ? detected.items.length : 0,
            submissions: itemCycles.flatMap(({ submissions }) => submissions),
            revokedRuns: itemCycles.reduce(
              (sum, cycle) => sum + cycle.revokedRuns,
              missingRevokedRuns + openIssueCheck.revokedRuns,
            ),
            failures: [
              ...preflight.failures,
              ...openIssueCheck.failures,
              ...evaluations.flatMap((evaluation) =>
                evaluation._tag === "Unfetched" ? [evaluation.failure] : [],
              ),
            ],
            preflightFindings: preflight.preflightFindings,
            nextPollAt: latestPollAt([nextPollAt, openIssueCheck.nextPollAt]),
            _tag:
              Option.isSome(preflight.nextPollAt) || Option.isSome(openIssueCheck.nextPollAt)
                ? "RateLimited"
                : "Polled",
          } satisfies RepositoryCycle;
        }).pipe(
          Effect.mapError((error): InterruptedRepositoryCycle => ({
            _tag: "InterruptedRepositoryCycle",
            error,
            failures: preflight.failures,
            preflightFindings: preflight.preflightFindings,
            nextPollAt: preflight.nextPollAt,
          })),
        );
      });

      // Bind only dependencies, preserving the caller's clock, logging and
      // tracing context on each cycle instead of capturing them at layer build.

      const repositoryServices = (yield* Effect.context<
        Effect.Services<ReturnType<typeof pollRepository>>
      >()).pipe(
        Context.pick(
          ConfigParser,
          CycleBudgets,
          ExpressionEngine,
          StreamCatalog,
          GitHubIdentity,
          GitHubPolling,
          ItemProjectionReader,
          ItemProjectionWriter,
          LabelReconciler,
          RepositoryLabelProjectionReader,
          RepositoryLabelProjectionWriter,
          RunEngine,
        ),
      );

      const poll = Effect.fn("PollingTriggers.poll")(
        function* (instance: LoadedInstance) {
          yield* hints.awaitBackoff;
          yield* Ref.update(retriedFailingItems, (retried) =>
            Option.contains(retried.instance, instance)
              ? retried
              : { instance: Option.some(instance), repositories: new Set<CursorKey>() },
          );

          const paused = new Set(
            (yield* loops.states).filter((state) => state.paused).map((state) => state.loop),
          );
          for (const loop of instance.loops) {
            if (onGitHubStream(loop) && paused.has(loop.name)) {
              yield* Effect.logDebug("Paused Loop skipped during repository polling", {
                loop: loop.name,
              });
            }
          }

          const intake = yield* openIntake(instance, paused);
          const resolved = (yield* resolveTriggerLoops(instance)).filter(
            ({ loop }) => !paused.has(loop.name),
          );
          const ciCycle = yield* ci.reconcile(instance, Option.none());
          // After the CI reconcile, which rechecks the CI fixes replayed by the resets pending when
          // it starts. The read also acknowledges the resets of unregistered repositories.
          const resets = yield* readResets(intake);
          const watched = watchedRepositories(instance, resolved, intake, resets);
          const cycle = yield* pollAll(
            watched,
            ciCycle,
            { latest, completedPolls, failureStreaks },
            { pollRepository, defer: hints.defer, publish: bus.publish, refused },
          );
          yield* reports.completed(cycle);
          yield* failures.replace(pollCycleReports(cycle)).pipe(
            Effect.catch((error) =>
              Effect.logError("Could not report the poll cycle's failures", {
                message: error.message,
              }),
            ),
          );
          return cycle;
        },
        Effect.provideContext(repositoryServices),
        ownership.withPermits(1),
      );

      const refreshHint = Effect.fn("PollingTriggers.refreshHint")(
        function* (instance: LoadedInstance, hint: ItemHint) {
          yield* Effect.annotateCurrentSpan({
            repository: hint.repository,
            item: Option.getOrUndefined(Option.map(hint.item, (item) => item.number)),
          });
          yield* hints.awaitBackoff;

          const paused = new Set(
            (yield* loops.states).filter((state) => state.paused).map((state) => state.loop),
          );

          const intake = yield* openIntake(instance, paused);
          const resolved = (yield* resolveTriggerLoops(instance)).filter(
            ({ loop }) => !paused.has(loop.name),
          );
          // Only a repository hint refreshes the Items of pending resets.
          const resets = Option.isNone(hint.item)
            ? yield* readResets(intake)
            : Result.succeed<ReadonlyArray<PendingReset>>([]);
          const watched = watchedRepositories(instance, resolved, intake, resets).find(
            ({ repository }) =>
              canonicalRepositoryName(repository.name) === canonicalRepositoryName(hint.repository),
          );
          if (watched === undefined) {
            yield* Effect.logInfo("Hint ignored for an unmanaged repository", {
              repository: hint.repository,
              item: Option.getOrUndefined(Option.map(hint.item, (item) => item.number)),
            });
            return;
          }
          const ciCycle = yield* ci.reconcile(instance, Option.some(hint.repository));
          yield* hints.defer(ciCycle.nextPollAt);
          if (Option.isSome(ciCycle.nextPollAt)) return;
          if (Option.isNone(hint.item)) {
            const cycle = yield* pollRepository(watched).pipe(
              Effect.catchTag("InterruptedRepositoryCycle", (failure) =>
                hints.defer(failure.nextPollAt).pipe(Effect.andThen(Effect.fail(failure.error))),
              ),
            );
            yield* Effect.logInfo("Hint refreshed the repository", {
              repository: hint.repository,
              changedItems: cycle.changedItems,
              submissions: cycle.submissions.length,
              failures: cycle.failures,
            });
            return;
          }
          // Item hints share the normal snapshot, projection and dedup path. They never
          // advance a REST cursor or replace the latest complete cycle's findings.
          const item = hint.item.value;
          const { cycle: result } = yield* observeChangedItem(
            watched.intake,
            watched.repository.name,
            item,
          );
          // The intake reports these failures; the self-write changed the Item, so the next poll
          // fetches it again and keeps it in the cursor while it fails.
          for (const failure of result.failures) {
            yield* Effect.logWarning("Hint could not evaluate a Loop on the Item", {
              repository: hint.repository,
              item: item.number,
              loop: failure.loop,
              stage: failure.stage,
              errorTag: failure.errorTag,
              message: failure.message,
            });
          }
          yield* Effect.logInfo("Hint refreshed the Item", {
            repository: hint.repository,
            item: item.number,
            submissions: result.submissions.length,
            revokedRuns: result.revokedRuns,
            failures: result.failures.length,
          });
        },
        Effect.provideContext(repositoryServices),
        (effect, _instance, hint) =>
          effect.pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (error._tag === "GitHubRateLimitError")
                  yield* hints.defer(Option.some(error.retryAt));
                yield* Effect.logWarning("Hint refresh failed; the normal poll will retry", {
                  repository: hint.repository,
                  item: Option.getOrUndefined(Option.map(hint.item, (item) => item.number)),
                  ...repositoryFailureLogFields(error),
                });
              }),
            ),
            ownership.withPermits(1),
          ),
      );

      // An accepted reload ends the wait for `intervalAt`, never the wait for
      // `requestedAt`, the time GitHub asked for.
      const waitForNextPoll = (
        instances: WatchedInstance,
        polled: LoadedInstance,
        intervalAt: number,
        requestedAt: number,
      ) =>
        Effect.gen(function* () {
          let target = Math.max(intervalAt, requestedAt);
          let seen = polled;
          while (true) {
            const remaining = target - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) return;
            const wake = yield* Effect.raceAllFirst([
              Effect.sleep(Duration.millis(remaining)).pipe(
                Effect.map((): PollWake => ({ _tag: "Due" })),
              ),
              hints.take.pipe(Effect.map((hint): PollWake => ({ _tag: "Hint", hint }))),
              reloadedFrom(instances, seen).pipe(
                Effect.map((instance): PollWake => ({ _tag: "Reloaded", instance })),
              ),
            ]);
            if (wake._tag === "Due") return;
            if (wake._tag === "Hint") {
              const currentInstance = yield* instances.get;
              yield* refreshHint(currentInstance, wake.hint);
              continue;
            }
            seen = wake.instance;
            target = requestedAt;
            const sleepMs = requestedAt - (yield* Clock.currentTimeMillis);
            if (sleepMs > 0) {
              yield* Effect.logInfo(
                "Instance reloaded; the next poll waits for the time GitHub asked for",
                { sleepMs },
              );
            } else {
              yield* Effect.logInfo(
                "Instance reloaded; polling now instead of after poll_interval",
              );
            }
          }
        });

      // `run` never returns, so wrapping it in Effect.fn would open a span that
      // never closes; `poll` opens the span for each cycle.
      const run = (instances: WatchedInstance): Effect.Effect<never> =>
        Effect.gen(function* () {
          const instance = yield* instances.get;
          const startedAt = yield* Clock.currentTimeMillis;
          const result = yield* Effect.result(poll(instance));
          if (Result.isFailure(result)) {
            const sleepMs = instance.config.settings.pollInterval * 1_000;
            yield* Effect.logError("Poll cycle could not read Loop runtime state; retrying", {
              errorTag: result.failure._tag,
              message: result.failure.message,
              operation: result.failure.operation,
              sleepMs,
            });
            yield* Effect.sleep(Duration.millis(sleepMs));
            return;
          }
          const cycle = result.success;
          const intervalAt = startedAt + instance.config.settings.pollInterval * 1_000;
          const requestedAt = Option.match(cycle.nextPollAt, {
            onNone: () => 0,
            onSome: DateTime.toEpochMillis,
          });
          const now = yield* Clock.currentTimeMillis;
          const sleepMs = Math.max(0, Math.max(intervalAt, requestedAt) - now);
          yield* Effect.logInfo("Poll cycle complete", {
            repositories: cycle.repositories,
            changedItems: cycle.changedItems,
            submissions: cycle.submissions.length,
            revokedRuns: cycle.revokedRuns,
            failures: cycle.failures.length,
            preflightFindings: cycle.preflightFindings.length,
            sleepMs,
          });
          yield* waitForNextPoll(instances, instance, intervalAt, requestedAt);
        }).pipe(Effect.forever);

      return {
        latest: Ref.get(latest),
        poll,
        run,
        hint: hints.offer,
        lastHint: reports.lastHint,
      };
    }),
  ).pipe(Layer.provide(ItemHints.layer));
}

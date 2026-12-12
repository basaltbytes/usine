import { CursorKey } from "@usine/core/cursor";
import { jsonKey } from "@usine/core/json-key";
import { RepositoryLabel } from "@usine/core/label";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { isGitHubStream } from "@usine/github/items";
import { PluginGitHub } from "@usine/github/plugin";
import {
  BaseRefHead,
  ChangedPullRequest,
  type ChangedItem,
  EntityTag,
  PollCursor,
} from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { PluginCursors, PluginFailures, PluginSettings } from "@usine/plugin/host";
import type {
  PendingReset,
  SourceContext,
  SubscribedLoop,
  Subscriptions,
  TriggerIntake,
} from "@usine/plugin/source";
import {
  type Brand,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Equal,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import type { DeclaredLabel } from "@usine/core/label";
import { latestPollAt } from "@usine/github/failure";
import { pollCycleReports } from "../failures.ts";
import { WebhookEndpoint } from "../webhook-endpoint.ts";
import type { GitHubSettings } from "../settings.ts";
import {
  type InterruptedRepositoryCycle,
  type PollCycle,
  type PollFailure,
  type RepositoryCycle,
  repositoryFailureLogFields,
} from "./cycle.ts";
import { changedItem, FailingItem } from "./evaluation-failures.ts";
import { ItemHints, type ItemHint } from "./hints.ts";
import { evaluateChangedItem } from "./item-cycle.ts";
import { checkOpenIssues, NO_OPEN_ISSUE_CHECK, OPEN_ISSUE_CHECK_INTERVAL } from "./open-issues.ts";
import { OpenPullRequest, openPullRequest, openPullRequestRefresh } from "./open-pull-requests.ts";
import { pollAll, type PollFailureStreaks } from "./poll-all.ts";
import type { FailureStreak } from "@usine/github/failure-streaks";
import { observeChangedItem, synchronizeLabels } from "./repository-sync.ts";
import { acknowledgeResets, planResetRefresh } from "./reset-refresh.ts";
import { retryUnfetchedItems, UnfetchedItem } from "./unfetched-items.ts";

const ITEM_CONCURRENCY = 4;

const cursorLogFields = (cursor: PollCursor) => ({
  watermark: Option.getOrNull(Option.map(cursor.watermark, DateTime.formatIso)),
  conditional: Option.isSome(cursor.entityTag),
});

const WatchKey = Schema.NonEmptyString.pipe(Schema.brand("GitHubPollWatchKey"));
type WatchKey = typeof WatchKey.Type;

class StoredPollCursor extends Schema.Class<
  StoredPollCursor,
  Brand.Brand<"@usine/plugin-github/polling/polling/StoredPollCursor">
>("@usine/plugin-github/StoredPollCursor")({
  boardVersion: Schema.Literal(5),
  openPullRequests: Schema.Array(OpenPullRequest),
  // A cursor written before polling recorded base branch heads has none, so every base branch
  // counts as moved on its first poll.
  baseRefHeads: Schema.Array(BaseRefHead).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  cursor: PollCursor,
  labelEntityTag: Schema.OptionFromNullOr(EntityTag),
  // The labels that `labelEntityTag` stands for. A cursor written before the source kept them has
  // none, so its next label read fetches the whole catalog.
  labels: Schema.Array(RepositoryLabel).pipe(
    Schema.OptionFromNullOr,
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  watches: Schema.Array(WatchKey).check(Schema.isUnique()),
  failingItems: Schema.Array(FailingItem).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  unfetchedItems: Schema.Array(UnfetchedItem).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
}) {}

interface WatchedRepository {
  readonly repository: RepositoryName;
  readonly declaredLabels: ReadonlyArray<DeclaredLabel>;
  readonly watches: ReadonlyArray<WatchKey>;
  /** Where the cycle hands the repository's items. */
  readonly intake: TriggerIntake;
  /** The pending cycle-budget resets that the intake gave the cycle, or why it couldn't. */
  readonly resets: Result.Result<ReadonlyArray<PendingReset>, PluginError>;
}

/** The key of a repository's cursor among the plugin's cursors, `plugin:github:poll:<repository>`. */
const cursorKey = (repository: RepositoryName): CursorKey =>
  CursorKey.make(`poll:${canonicalRepositoryName(repository)}`);

// A loop's watch is its name and the key of its trigger, which changes when the trigger's stream,
// `if`, `label`, `without`, `backfill` or settings change, so that each of these changes re-polls
// the repository and a loop that turns backfill on reads the items that already exist.
const watchKey = ({ name, key }: SubscribedLoop): WatchKey => WatchKey.make(jsonKey([name, key]));

const decodeWatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Unknown)),
);

/**
 * Returns the loop names of watches written before the source read its loops through the plugin
 * contract, which hold the loop's name, its stream and its `if` and so have at least three
 * entries, or `None` when one of `watches` has the current form.
 */
const legacyWatchNames = (watches: ReadonlyArray<WatchKey>): Option.Option<ReadonlyArray<string>> =>
  Option.all(
    watches.map((watch) =>
      Option.flatMap(decodeWatch(watch), (entries) =>
        entries.length >= 3 && Schema.is(Schema.String)(entries[0])
          ? Option.some(entries[0])
          : Option.none(),
      ),
    ),
  ).pipe(Option.filter(() => watches.length > 0));

const loopNames = (watches: ReadonlyArray<WatchKey>): ReadonlyArray<string> =>
  watches.flatMap((watch) =>
    Option.toArray(
      Option.flatMap(decodeWatch(watch), ([name]) =>
        Schema.is(Schema.String)(name) ? Option.some(name) : Option.none(),
      ),
    ),
  );

const sameNames = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length &&
  [...left].sort().every((value, index) => value === [...right].sort()[index]);

const watchedRepositories = (
  { loops, repositories }: Subscriptions,
  intake: TriggerIntake,
  resets: WatchedRepository["resets"],
): ReadonlyArray<WatchedRepository> =>
  repositories.map(({ repository, labels }) => {
    const watched = loops.filter(
      (loop) =>
        isGitHubStream(loop.stream) &&
        loop.repositories.some(
          (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
        ),
    );
    return {
      repository,
      declaredLabels: labels,
      watches: watched.map(watchKey).sort(),
      intake,
      resets,
    };
  });

const sameWatches = (left: ReadonlyArray<WatchKey>, right: ReadonlyArray<WatchKey>): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/**
 * Completes on a reload after a poll's read of the subscriptions. Unlike `SourceContext.changed`,
 * it survives the hints' reads and the next poll's wait for the GitHub backoff.
 */
interface ReloadWatch {
  readonly scope: Scope.Scope;
  readonly reloaded: Ref.Ref<Option.Option<Deferred.Deferred<void>>>;
}

/** The reason a wait between cycles ends. */
type PollWake =
  | { readonly _tag: "Due" }
  | { readonly _tag: "Hint"; readonly hint: ItemHint }
  | { readonly _tag: "Reloaded" };

/** Keeps the registered repositories' Boards current and hands their changed Items to the intake. */
export class PollingTriggers extends Context.Service<
  PollingTriggers,
  {
    /**
     * Polls every registered repository and hands its changed Items to the intake. Reports
     * repository failures without stopping the others; fails only when the subscriptions can't be
     * read.
     */
    readonly poll: (context: SourceContext) => Effect.Effect<PollCycle, PluginError>;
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
     * Runs cycles at the configured interval and processes hints, respecting the instance's GitHub
     * backoff. A change of the subscriptions starts the next cycle immediately, unless GitHub asked
     * to wait longer.
     */
    readonly run: (context: SourceContext) => Effect.Effect<never>;
  }
>()("@usine/plugin-github/polling/polling/PollingTriggers") {
  /** Provides polling and hint handling through the `github` host service. */
  static readonly layer = Layer.effect(
    PollingTriggers,
    Effect.gen(function* () {
      const github = yield* PluginGitHub;
      const cursors = yield* PluginCursors;
      const failures = yield* PluginFailures;
      const endpoint = yield* WebhookEndpoint;
      const { pollInterval } = yield* PluginSettings<GitHubSettings>();
      const failureStreaks: PollFailureStreaks = yield* Ref.make<
        ReadonlyMap<string, FailureStreak<PollFailure>>
      >(new Map());
      const hints = yield* ItemHints;
      const ownership = yield* Semaphore.make(1);
      // A failing Item is fetched again only on its repository's first completed cycle after the
      // source starts or the instance is reloaded.
      const retriedFailingItems = yield* Ref.make<ReadonlySet<CursorKey>>(new Set());
      // When each repository's open issues were last successfully checked against GitHub.
      const openIssueChecks = yield* Ref.make<ReadonlyMap<CursorKey, number>>(new Map());

      /** Reads the pending resets once for a cycle; a failure fails each repository's cycle. */
      const readResets = (intake: TriggerIntake) =>
        intake.resets.pipe(
          Effect.tapError((error) =>
            Effect.logWarning(
              "Could not read the pending cycle budget resets; the repositories' cycles fail and the next poll retries",
              { message: error.message },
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
          labels: Option.none(),
          watches,
          failingItems: [],
          unfetchedItems: [],
        });

      const writeCursor = Effect.fn("PollingTriggers.writeCursor")(function* (
        watched: WatchedRepository,
        cursor: StoredPollCursor,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository });
        yield* cursors.write(cursorKey(watched.repository), StoredPollCursor, cursor);
      });

      const readCursor = Effect.fn("PollingTriggers.readCursor")(function* (
        watched: WatchedRepository,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository });
        const stored = yield* cursors.read(cursorKey(watched.repository), StoredPollCursor);
        if (Option.isNone(stored)) return emptyCursor(watched.watches);
        if (sameWatches(stored.value.watches, watched.watches)) return stored.value;
        const legacy = legacyWatchNames(stored.value.watches);
        if (Option.isSome(legacy) && sameNames(legacy.value, loopNames(watched.watches))) {
          // The watches of an earlier version name the same loops, whose triggers it can't compare,
          // so the cursor is kept and its watches take the current form.
          const upgraded = StoredPollCursor.make({ ...stored.value, watches: watched.watches });
          yield* writeCursor(watched, upgraded);
          yield* Effect.logInfo("Kept the repository's cursor and rewrote its watched loops", {
            repository: watched.repository,
            watches: watched.watches.length,
          });
          return upgraded;
        }
        yield* Effect.logInfo("Watched loops changed; re-polling the repository from scratch", {
          repository: watched.repository,
          previousWatches: stored.value.watches.length,
          currentWatches: watched.watches.length,
        });
        return emptyCursor(watched.watches);
      });

      /** Checks open issues unless the last successful check started less than 10 minutes ago. */
      const checkOpenIssuesWhenDue = Effect.fn("PollingTriggers.checkOpenIssuesWhenDue")(function* (
        watched: WatchedRepository,
        fetched: ReadonlyMap<number, ChangedItem>,
        cursor: PollCursor,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository });
        const key = cursorKey(watched.repository);
        const now = yield* Clock.currentTimeMillis;

        const lastCheck = (yield* Ref.get(openIssueChecks)).get(key);
        if (
          lastCheck !== undefined &&
          now - lastCheck < Duration.toMillis(OPEN_ISSUE_CHECK_INTERVAL)
        ) {
          yield* Effect.logDebug("Open issues were checked less than 10 minutes ago; skipped", {
            repository: watched.repository,
            lastCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(lastCheck)),
          });
          return { ...NO_OPEN_ISSUE_CHECK, repairs: [] };
        }
        const checked = yield* checkOpenIssues(watched.intake, watched.repository);
        const missed = checked.changed.filter(({ number }) => !fetched.has(number));
        if (missed.length > 0) {
          yield* Effect.logInfo("Refreshing issues that changed since their last observation", {
            repository: watched.repository,
            ...cursorLogFields(cursor),
            items: missed.map(({ number, updatedAt }) => ({
              number,
              updatedAt: DateTime.formatIso(updatedAt),
            })),
          });
        }
        const repairs = yield* Effect.forEach(
          missed,
          (item) =>
            evaluateChangedItem(watched.intake, watched.repository, item, {
              detected: false,
              openPullRequest: false,
            }),
          { concurrency: ITEM_CONCURRENCY },
        );
        if (checked.failures.length === 0 && Option.isNone(checked.nextPollAt)) {
          yield* Ref.update(openIssueChecks, (checks) => new Map(checks).set(key, now));
        } else {
          yield* Effect.logInfo("Open-issue check remains due for the next poll cycle", {
            repository: watched.repository,
            failures: checked.failures.length,
            rateLimited: Option.isSome(checked.nextPollAt),
          });
        }
        return { ...checked, repairs };
      });

      const pollRepository = Effect.fn("PollingTriggers.pollRepository")(function* (
        watched: WatchedRepository,
      ) {
        yield* Effect.annotateCurrentSpan({ repository: watched.repository });
        const pendingResets = yield* Effect.fromResult(watched.resets);
        const resetRefresh = yield* planResetRefresh(watched.repository, pendingResets);
        const stored =
          resetRefresh._tag === "FromScratch"
            ? emptyCursor(watched.watches)
            : yield* readCursor(watched);
        const preflight = yield* synchronizeLabels(
          watched.intake,
          watched.repository,
          watched.declaredLabels,
          { entityTag: stored.labelEntityTag, labels: stored.labels },
        );
        yield* hints.defer(preflight.nextPollAt);
        return yield* Effect.gen(function* () {
          // Label creation finishes before change detection and Item evaluation
          // begin, including on the first cycle after `usine up`.
          const detected = yield* github.polling.changes(watched.repository, stored.cursor);
          yield* hints.defer(detected.backoffUntil);

          const retrying = (yield* Ref.get(retriedFailingItems)).has(cursorKey(watched.repository))
            ? []
            : stored.failingItems;
          // Items fetched whatever detection reports: those a GitHub server error deferred in the
          // last cycle, and those a cycle-budget reset names.
          const targeted = [
            ...(yield* retryUnfetchedItems(watched.repository, stored.unfetchedItems)),
            ...resetRefresh.items,
          ];
          const detectedItems = detected._tag === "RepositoryChanges" ? detected.items : [];
          const detectedNumbers = new Set(detectedItems.map(({ number }) => number));
          // Mergeability changes when the base branch moves, without an updated_at or ETag change
          // on the pull request, so open pull requests stay in the cursor.
          const refresh = yield* openPullRequestRefresh(
            watched.repository,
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
              repository: watched.repository,
              changedItems: detected.items.length,
              backlog: detected.backlog,
            });
          }
          if (retrying.length > 0) {
            yield* Effect.logInfo(
              "Evaluating Items whose Loops failed before this process started or the instance was reloaded",
              {
                repository: watched.repository,
                items: retrying.map(({ number }) => number).join(", "),
              },
            );
          }
          const nextPollAt = latestPollAt([detected.nextPollAt, preflight.nextPollAt]);
          yield* Effect.logDebug("Refreshing detected Items and open pull requests", {
            repository: watched.repository,
            detection: detected._tag,
            ...cursorLogFields(stored.cursor),
            openPullRequests: stored.openPullRequests.length,
            refreshedPullRequests: refresh.refreshed.length,
            items: items.size,
          });
          const evaluations = yield* Effect.forEach(
            items.values(),
            (item) =>
              evaluateChangedItem(watched.intake, watched.repository, item, {
                detected: detectedNumbers.has(item.number),
                openPullRequest: stored.openPullRequests.some(
                  ({ number }) => number === item.number,
                ),
              }),
            { concurrency: ITEM_CONCURRENCY },
          );
          const openIssueCheck = yield* checkOpenIssuesWhenDue(watched, items, stored.cursor);
          yield* hints.defer(openIssueCheck.nextPollAt);
          evaluations.push(...openIssueCheck.repairs);
          const observed = evaluations.flatMap((evaluation) =>
            evaluation._tag === "Evaluated" ? [evaluation] : [],
          );
          const unfetchedItems = evaluations
            .flatMap((evaluation) =>
              evaluation._tag === "Unfetched" ? [evaluation.unfetched] : [],
            )
            .sort((left, right) => left.number - right.number);
          const evaluated = new Set(
            evaluations.flatMap((evaluation) =>
              evaluation._tag === "Unfetched" ? [] : [evaluation.item.number],
            ),
          );
          const itemCycles = observed.map(({ cycle }) => cycle);
          // An Item the cycle did not evaluate keeps its recorded failures.
          const failingItems = [
            ...stored.failingItems.filter(({ number }) => !evaluated.has(number)),
            ...observed.flatMap(({ failing }) => Option.toArray(failing)),
          ].sort((left, right) => left.number - right.number);
          // An open pull request the cycle did not evaluate keeps its entry.
          const openPullRequests = [
            ...stored.openPullRequests.filter(({ number }) => !evaluated.has(number)),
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
            labelEntityTag: preflight.catalog.entityTag,
            labels: preflight.catalog.labels,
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
            evaluations.length > 0 ||
            preflight.entityTagChanged ||
            !Equal.equals(baseRefHeads, stored.baseRefHeads)
          ) {
            yield* writeCursor(watched, nextCursor);
          }
          yield* Ref.update(
            retriedFailingItems,
            (retried) => new Set([...retried, cursorKey(watched.repository)]),
          );
          yield* acknowledgeResets(
            watched.intake,
            watched.repository,
            resetRefresh.resets,
            unfetchedItems,
          );
          yield* watched.intake.completed(watched.repository);
          return {
            // Refreshed open PRs are observed, not reported as changed by
            // GitHub; counting them would make every idle poll look busy.
            changedItems: detected._tag === "RepositoryChanges" ? detected.items.length : 0,
            submissions: itemCycles.flatMap(({ submissions }) => submissions),
            revokedRuns: itemCycles.reduce((sum, cycle) => sum + cycle.revokedRuns, 0),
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

      /**
       * Returns whether the instance was reloaded since the previous poll's read, and watches for
       * the next reload. A watch that hasn't completed stays: when it completes after this read, the
       * wait ends and the next poll counts the reload.
       */
      const watchReloads = Effect.fnUntraced(function* (
        context: SourceContext,
        watch: ReloadWatch,
      ) {
        const previous = yield* Ref.get(watch.reloaded);
        if (Option.isSome(previous) && !(yield* Deferred.isDone(previous.value))) return false;
        const reloaded = yield* Deferred.make<void>();
        // `changed` waits for a change after the last read of the subscriptions, and a hint reads
        // them too. Started now, under the poll's permit, it waits for a change after this read,
        // so a reload that a hint reads first still counts.
        yield* context.changed.pipe(
          Effect.andThen(Deferred.succeed(reloaded, undefined)),
          Effect.forkIn(watch.scope, { startImmediately: true }),
        );
        yield* Ref.set(watch.reloaded, Option.some(reloaded));
        return Option.isSome(previous);
      });

      const pollWith = Effect.fn("PollingTriggers.poll")(
        function* (context: SourceContext, reloads: Option.Option<ReloadWatch>) {
          yield* hints.awaitBackoff;
          const subscriptions = yield* context.subscriptions;
          if (Option.isSome(reloads) && (yield* watchReloads(context, reloads.value))) {
            yield* Ref.set(retriedFailingItems, new Set());
            yield* Effect.logInfo(
              "Instance reloaded since the previous poll; failing Items are evaluated again",
            );
          }
          // The intake returns the resets that the core's CI reconcile has seen, so the CI fixes
          // they replayed are admitted first. The read also acknowledges the resets of unregistered
          // repositories.
          const resets = yield* readResets(context.intake);
          const watched = watchedRepositories(subscriptions, context.intake, resets);
          const cycle = yield* pollAll(watched, failureStreaks, {
            pollRepository,
            defer: hints.defer,
          });
          yield* failures.replace([...pollCycleReports(cycle), ...(yield* endpoint.reports)]).pipe(
            Effect.catch((error) =>
              Effect.logError("Could not report the poll cycle's failures", {
                message: error.message,
              }),
            ),
          );
          return cycle;
        },
        Effect.provideService(PluginGitHub, github),
        ownership.withPermits(1),
      );

      const poll = (context: SourceContext) => pollWith(context, Option.none());

      const refreshHint = Effect.fn("PollingTriggers.refreshHint")(
        function* (context: SourceContext, hint: ItemHint) {
          yield* Effect.annotateCurrentSpan({
            repository: hint.repository,
            item: Option.getOrUndefined(Option.map(hint.item, (item) => item.number)),
          });
          yield* hints.awaitBackoff;
          const subscriptions = yield* context.subscriptions;
          // Only a repository hint refreshes the Items of pending resets.
          const resets = Option.isNone(hint.item)
            ? yield* readResets(context.intake)
            : Result.succeed<ReadonlyArray<PendingReset>>([]);
          const watched = watchedRepositories(subscriptions, context.intake, resets).find(
            ({ repository }) =>
              canonicalRepositoryName(repository) === canonicalRepositoryName(hint.repository),
          );
          if (watched === undefined) {
            yield* Effect.logInfo("Hint ignored for an unregistered repository", {
              repository: hint.repository,
              item: Option.getOrUndefined(Option.map(hint.item, (item) => item.number)),
            });
            return;
          }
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
            watched.repository,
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
        Effect.provideService(PluginGitHub, github),
        (effect, _context, hint) =>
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

      // A reload ends the wait for `intervalAt`, never the wait for `requestedAt`, the time GitHub
      // asked for. The next poll resets the failing Items' retries.
      const waitForNextPoll = (
        context: SourceContext,
        reloaded: Option.Option<Deferred.Deferred<void>>,
        intervalAt: number,
        requestedAt: number,
      ) =>
        Effect.gen(function* () {
          let target = Math.max(intervalAt, requestedAt);
          let changed = false;
          while (true) {
            const remaining = target - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) return;
            const wake = yield* Effect.raceAllFirst([
              Effect.sleep(Duration.millis(remaining)).pipe(
                Effect.map((): PollWake => ({ _tag: "Due" })),
              ),
              hints.take.pipe(Effect.map((hint): PollWake => ({ _tag: "Hint", hint }))),
              // Once the instance was reloaded, the next cycle reads it, so the completed watch
              // isn't raced again.
              ...(changed || Option.isNone(reloaded)
                ? []
                : [
                    Deferred.await(reloaded.value).pipe(
                      Effect.map((): PollWake => ({ _tag: "Reloaded" })),
                    ),
                  ]),
            ]);
            if (wake._tag === "Due") return;
            if (wake._tag === "Hint") {
              yield* refreshHint(context, wake.hint);
              continue;
            }
            changed = true;
            target = requestedAt;
            const sleepMs = requestedAt - (yield* Clock.currentTimeMillis);
            if (sleepMs > 0) {
              yield* Effect.logInfo(
                "Subscriptions changed; the next poll waits for the time GitHub asked for",
                { sleepMs },
              );
            } else {
              yield* Effect.logInfo(
                "Subscriptions changed; polling now instead of after poll_interval",
              );
            }
          }
        });

      const intervalMs = pollInterval * 1_000;

      // `run` never returns, so wrapping it in Effect.fn would open a span that
      // never closes; `poll` opens the span for each cycle.
      const run = (context: SourceContext): Effect.Effect<never> =>
        Effect.gen(function* () {
          const watch: ReloadWatch = {
            scope: yield* Effect.scope,
            reloaded: yield* Ref.make(Option.none<Deferred.Deferred<void>>()),
          };
          return yield* Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            const result = yield* Effect.result(pollWith(context, Option.some(watch)));
            if (Result.isFailure(result)) {
              yield* Effect.logError("Poll cycle could not read its subscriptions; retrying", {
                message: result.failure.message,
                sleepMs: intervalMs,
              });
              yield* Effect.sleep(Duration.millis(intervalMs));
              return;
            }
            const cycle = result.success;
            const intervalAt = startedAt + intervalMs;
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
            const reloaded = yield* Ref.get(watch.reloaded);
            yield* waitForNextPoll(context, reloaded, intervalAt, requestedAt);
          }).pipe(Effect.forever);
        }).pipe(Effect.scoped);

      return { poll, run, hint: hints.offer };
    }),
  ).pipe(Layer.provide(ItemHints.layer));
}

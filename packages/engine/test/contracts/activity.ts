import { assert, describe, it } from "@effect/vitest";
import { InstanceScope } from "@usine/core/access";
import { ActivitySequence } from "@usine/core/activity";
import { AttemptContext } from "@usine/core/attempt";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import { type ChangeAudience, ChangeBus } from "@usine/core/changes";
import { CiFailed } from "@usine/core/ci";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopName, LoopOutcome, OutcomeName } from "@usine/core/loop";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Layer, Option, Result } from "effect";
import {
  ActivityLog,
  type ActivityDraft,
  type ActivityEntry,
  type ActivityQuery,
  mergedOnceKey,
} from "../../src/activity/activity.ts";
import { RejectedCompletion } from "../../src/engine/lifecycle.ts";
import { RetryRequest } from "../../src/engine/retry.ts";
import { Submission } from "../../src/engine/submission.ts";
import {
  ItemActivity,
  noItemChanges,
  ItemContentHash,
  type ItemEvent,
  ItemProjection,
  ItemProjectionWriter,
} from "../../src/item-projection/item-projection.ts";
import { LoopControl } from "../../src/loop-control/loop-control.ts";
import {
  PullRequestMergeRecord,
  PullRequestMerges,
} from "../../src/pull-request-merges/pull-request-merges.ts";
import { RunStore } from "../../src/store/store.ts";
import { head, policy, pushed } from "../ci-fixtures.ts";
import { lifecycleSubmission, noGreenLabels } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence, WriteFailures } from "./adapter.ts";

const member = OperatorLogin.make("octocat");
const at = DateTime.makeUnsafe("2026-12-20T10:00:00Z");

const latest: ActivityQuery = {
  cursor: { _tag: "Latest" },
  limit: 50,
  scope: { _tag: "Instance" },
  categories: Option.none(),
  project: Option.none(),
  itemKey: Option.none(),
  run: Option.none(),
  failed: Option.none(),
};
const oldestFirst = {
  ...latest,
  cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
} as const;

const merged = (repository: RepositoryName): ActivityDraft => ({
  event: { type: "item.merged", details: {} },
  at,
  actor: Option.none(),
  repository: Option.some(repository),
  itemKey: Option.none(),
  run: Option.none(),
  loop: Option.none(),
  onceKey: Option.none(),
});

const types = (entries: ReadonlyArray<ActivityEntry>) => entries.map(({ event }) => event.type);
/** Returns what an entry tells: its type, details, and actor. */
const told = ({ event, actor }: ActivityEntry) => [
  event.type,
  event.details,
  Option.getOrNull(Option.map(actor, ({ kind, name }) => `${kind} ${name}`)),
];

const begin = Effect.fn("begin")(function* (runId: RunId) {
  const store = yield* RunStore;
  const started = yield* store.beginAttempt(
    runId,
    WorkerName.make("local"),
    "local",
    Option.none(),
  );
  assert(started._tag === "AttemptStarted");
  return started.execution.attempt;
});
const failWith = (runId: RunId, failure: AttemptFailure) =>
  Effect.gen(function* () {
    const store = yield* RunStore;
    const attempt = yield* begin(runId);
    yield* store.finishAttempt(attempt, Result.fail(failure), "UnlessUnmatched", noGreenLabels);
  });

/** A change bus that keeps the notices of activity entries. */
const recordingBus = () => {
  const entries: Array<{ readonly audience: ChangeAudience; readonly id: string }> = [];
  const layer = Layer.succeed(ChangeBus)({
    publish: (changes) =>
      Effect.sync(() => {
        for (const { audience, target } of changes)
          if (target.kind === "activity-entry") entries.push({ audience, id: target.id });
      }),
    open: Effect.die("this test reads no notices back"),
  });
  return { entries, layer };
};

const storedItem = (key: string, repository: Option.Option<RepositoryName>) =>
  ItemProjection.make({
    itemKey: ItemKey.make(key),
    repository,
    source: PluginName.make("github"),
    stream: StreamName.make("github.pr"),
    ordinal: 42,
    contentHash: ItemContentHash.make(key),
    payload: { title: `Title of ${key}`, url: "https://github.com/basaltbytes/usine/pull/42" },
  });
const itemEvent = (
  event: ItemEvent["event"],
  onceKey: Option.Option<string> = Option.none(),
): ItemEvent => ({
  event,
  at,
  actor: Option.none(),
  run: Option.none(),
  loop: Option.none(),
  onceKey,
});
/** Tells `events` of every stored change of an item. */
const eventsOfItems = (events: ReadonlyArray<ItemEvent>) =>
  Layer.succeed(ItemActivity, {
    prepare: () => Effect.succeed(() => Effect.succeed({ ...noItemChanges, events })),
  });

export const activityContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} ActivityLog contract`, () => {
    it.live("stores and announces an entry only with the change that it records", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const { entries: announced, layer: bus } = recordingBus();
        yield* Effect.gen(function* () {
          const store = yield* RunStore;
          const log = yield* ActivityLog;
          const failures = yield* WriteFailures;
          const runId = RunId.make("rolled-back");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const allow = yield* failures.rejectMomentInsert;
          yield* store
            .beginAttempt(runId, WorkerName.make("local"), "local", Option.none())
            .pipe(Effect.flip);
          const during = yield* log.page(oldestFirst);
          assert.deepStrictEqual(types(during.entries), ["run.opened"]);
          const rolledBack = yield* store.snapshot(runId);
          assert.deepStrictEqual(rolledBack.attempts, []);
          assert.lengthOf(announced, 1);
          yield* allow;
          yield* store.beginAttempt(runId, WorkerName.make("local"), "local", Option.none());
          const after = yield* log.page(oldestFirst);
          assert.deepStrictEqual(types(after.entries), ["run.opened", "attempt.started"]);
          const { repository } = lifecycleSubmission;
          assert.deepStrictEqual(
            announced,
            after.entries.map(({ sequence }) => ({
              audience: { _tag: "Repository" as const, repository },
              id: String(sequence),
            })),
          );
        }).pipe(Effect.provide(fixture.open.pipe(Layer.provide(bus))));
      }).pipe(Effect.scoped),
    );

    it.live("announces an item's entry to its repository and a loop's to the instance", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const { entries: announced, layer: bus } = recordingBus();
        const repository = RepositoryName.make("acme/demo");
        yield* Effect.gen(function* () {
          const items = yield* ItemProjectionWriter;
          const loops = yield* LoopControl;
          yield* items.upsert(storedItem("item", Option.some(repository)));
          yield* loops.pause(LoopName.make("acme/implement"));
          const { entries } = yield* (yield* ActivityLog).page(oldestFirst);
          assert.deepStrictEqual(types(entries), ["item.closed", "loop.paused"]);
          const audiences = [{ _tag: "Repository" as const, repository }, InstanceScope.make()];
          assert.deepStrictEqual(
            announced,
            entries.map(({ sequence }, index) => ({
              audience: audiences[index] ?? InstanceScope.make(),
              id: String(sequence),
            })),
          );
        }).pipe(
          Effect.provide(
            fixture.open.pipe(
              Layer.provide(
                Layer.merge(bus, eventsOfItems([itemEvent({ type: "item.closed", details: {} })])),
              ),
            ),
          ),
        );
      }).pipe(Effect.scoped),
    );

    it.live("logs one opening, one CI wait, and one resolution, and no restart as a retry", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const log = yield* ActivityLog;
          const runId = RunId.make("waited");
          const waiting = Submission.make({
            ...lifecycleSubmission,
            ciPolicy: Option.some(policy),
          });
          yield* store.recordAndClaim(waiting, runId);
          yield* store.recordAndClaim(waiting, runId);
          // Another event that claims the same run ID doesn't open the run again.
          yield* store.recordAndClaim(
            Submission.make({
              ...waiting,
              event: Event.make({
                ...waiting.event,
                id: EventId.make("same-run"),
                dedupKey: DedupKey.make("same-run"),
              }),
              itemKey: ItemKey.make("same-run-item"),
            }),
            runId,
          );
          const interrupted = yield* begin(runId);
          yield* store.interruptAttempt(runId, interrupted.id);
          const reported = yield* begin(runId);
          yield* store.finishAttempt(
            reported,
            Result.succeed(pushed),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const stale = CommitSha.make("b".repeat(40));
          const settled = yield* store.settleCi(
            runId,
            stale,
            CiFailed.make({ message: "The tests of an older head failed" }),
          );
          assert.isFalse(settled);
          for (let settling = 0; settling < 2; settling++)
            yield* store.settleCi(runId, head, CiFailed.make({ message: "The tests failed" }));
          // A green rerun of the checks resolves the failure, and no member does.
          for (let resolving = 0; resolving < 2; resolving++)
            yield* store.resolveFailure(runId, reported.id, Option.none());

          const { entries } = yield* log.page({ ...oldestFirst, run: Option.some(runId) });
          const agent = "agent developer";
          assert.deepStrictEqual(entries.map(told), [
            ["run.opened", { approval: false }, "usine usine"],
            ["attempt.started", { number: 1, worker: "local", harness: "claude" }, agent],
            ["attempt.failed", { number: 1, failure: "InfraFailure" }, agent],
            ["attempt.started", { number: 2, worker: "local", harness: "claude" }, agent],
            ["run.waiting-for-checks", { pullRequest: 815, head }, "usine usine"],
            [
              "run.closed",
              { state: "Failed", outcome: null, failure: "AgentFailure", fixRun: null },
              agent,
            ],
            ["run.failure-resolved", {}, null],
          ]);
        }),
      ),
    );

    it.live("logs a picked outcome as a closing alone, and a resolved failure as resolved", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const log = yield* ActivityLog;
          const runId = RunId.make("picked");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const outcome = OutcomeName.make("done");
          const failure = AgentFailure.make({ message: "No outcome" });
          const attempt = yield* begin(runId);
          yield* store.finishAttempt(
            attempt,
            Result.fail(
              new RejectedCompletion({
                failure,
                result: StepResult.make({ message: "Done", facts: [] }),
                outcomes: [outcome],
              }),
            ),
            "UnlessUnmatched",
            noGreenLabels,
          );
          yield* store.pickOutcome(
            runId,
            attempt.id,
            outcome,
            Option.some(member),
            LoopOutcome.make({ when: "The work is done", add: [], remove: [] }),
          );
          const other = RunId.make("resolved");
          yield* store.recordAndClaim(
            Submission.make({
              ...lifecycleSubmission,
              event: Event.make({
                ...lifecycleSubmission.event,
                id: EventId.make("other-event"),
                dedupKey: DedupKey.make("other-event"),
              }),
              itemKey: ItemKey.make("other-item"),
            }),
            other,
          );
          const failed = yield* begin(other);
          yield* store.finishAttempt(
            failed,
            Result.fail(failure),
            "UnlessUnmatched",
            noGreenLabels,
          );
          yield* store.resolveFailure(other, failed.id, Option.some(member));

          const endOf = Effect.fn(function* (run: RunId) {
            const { entries } = yield* log.page({ ...latest, limit: 2, run: Option.some(run) });
            return entries.map(told);
          });
          const closed = (state: string, picked: string | null, tag: string | null) => [
            "run.closed",
            { state, outcome: picked, failure: tag, fixRun: null },
          ];
          const endOfPicked = yield* endOf(runId);
          assert.deepStrictEqual(endOfPicked, [
            [...closed("Succeeded", outcome, null), `member ${member}`],
            [...closed("Failed", null, "AgentFailure"), "agent developer"],
          ]);
          const endOfResolved = yield* endOf(other);
          assert.deepStrictEqual(endOfResolved, [
            ["run.failure-resolved", {}, `member ${member}`],
            [...closed("Failed", null, "AgentFailure"), "agent developer"],
          ]);
        }),
      ),
    );

    it.effect("logs a pause and a resumption once, however often a member asks", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const loops = yield* LoopControl;
          const log = yield* ActivityLog;
          const loop = LoopName.make("acme/implement");
          const { unpause, pause } = loops;
          for (const ask of [unpause, pause, pause, unpause, unpause])
            yield* ask(loop).pipe(Effect.provideService(ActingMember, Option.some(member)));
          const { entries } = yield* log.page(oldestFirst);
          assert.deepStrictEqual(entries.map(told), [
            ["loop.paused", {}, `member ${member}`],
            ["loop.resumed", {}, `member ${member}`],
          ]);
        }),
      ),
    );

    it.effect("selects by category, project, item, run, and failure", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const log = yield* ActivityLog;
          const implement = LoopName.make("acme/implement");
          const item = ItemKey.make("item-1");
          const run = RunId.make("run-1");
          const ofRun = {
            ...merged(RepositoryName.make("acme/demo")),
            itemKey: Option.some(item),
            run: Option.some(run),
            loop: Option.some(implement),
          };
          const paused = (loop: string): ActivityDraft => ({
            ...merged(RepositoryName.make("acme/demo")),
            event: { type: "loop.paused", details: {} },
            repository: Option.none(),
            loop: Option.some(LoopName.make(loop)),
          });
          const drafts: ReadonlyArray<ActivityDraft> = [
            { ...ofRun, event: { type: "run.opened", details: { approval: false } } },
            {
              ...ofRun,
              event: {
                type: "run.closed",
                details: { state: "Failed", outcome: null, failure: "AgentFailure", fixRun: null },
              },
            },
            {
              ...merged(RepositoryName.make("acme/demo")),
              event: { type: "checks.passed", details: { head } },
              itemKey: Option.some(item),
            },
            paused("acme/implement"),
            // The other project's name starts with this one's.
            paused("acme-labs/implement"),
            merged(RepositoryName.make("acme-labs/demo")),
          ];
          yield* Effect.forEach(drafts, log.append, { discard: true });
          const project = Option.some({
            name: "acme",
            repositories: [RepositoryName.make("acme/demo")],
          });
          const selections: ReadonlyArray<
            readonly [Partial<ActivityQuery>, ReadonlyArray<number>]
          > = [
            [{}, [1, 2, 3, 4, 5, 6]],
            [{ categories: Option.some(["checks", "loops"]) }, [3, 4, 5]],
            [{ project }, [1, 2, 3, 4]],
            [{ itemKey: Option.some(item) }, [1, 2, 3]],
            [{ itemKey: Option.some(ItemKey.make("item-2")) }, []],
            [{ run: Option.some(run) }, [1, 2]],
            [{ run: Option.some(RunId.make("run-2")) }, []],
            [{ failed: Option.some(true) }, [2]],
            [{ failed: Option.some(false), project }, [1, 3, 4]],
          ];
          for (const [selection, expected] of selections) {
            const { entries } = yield* log.page({ ...oldestFirst, ...selection });
            assert.deepStrictEqual(
              entries.map(({ sequence }) => Number(sequence)),
              expected,
            );
          }
        }),
      ),
    );

    it.effect("hides an item that moved to a repository that the reader can't read", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const log = yield* ActivityLog;
          const items = yield* ItemProjectionWriter;
          const target = RepositoryName.make("acme/target");
          const item = storedItem("source-item", Option.some(RepositoryName.make("Acme/Source")));
          const alert = storedItem("alert", Option.none());
          const unstored = ItemKey.make("unstored");
          for (const itemKey of [item.itemKey, alert.itemKey, unstored])
            yield* log.append({ ...merged(target), itemKey: Option.some(itemKey) });
          yield* items.upsert(item);
          yield* items.upsert(alert);
          const readerOf = (...repositories: ReadonlyArray<string>) => ({
            ...oldestFirst,
            scope: {
              _tag: "Repositories",
              repositories: repositories.map((name) => RepositoryName.make(name)),
            } as const,
          });
          const shown = Effect.fn(function* (query: ActivityQuery) {
            const { entries } = yield* log.page(query);
            return entries.map((entry) => [
              Option.getOrNull(entry.itemKey),
              Option.getOrNull(Option.map(entry.item, ({ title }) => title)),
            ]);
          });
          const readable = [
            ["source-item", "Title of source-item"],
            ["alert", "Title of alert"],
            [null, null],
          ];
          const ofBoth = yield* shown(readerOf("acme/target", "acme/source"));
          assert.deepStrictEqual(ofBoth, readable);
          const ofTarget = yield* shown(readerOf("acme/target"));
          assert.deepStrictEqual(ofTarget, [[null, null], ...readable.slice(1)]);

          const itemKey = Option.some(item.itemKey);
          const found = yield* shown({ ...readerOf("acme/target", "acme/source"), itemKey });
          assert.lengthOf(found, 1);
          const probed = yield* shown({ ...readerOf("acme/target"), itemKey });
          assert.deepStrictEqual(probed, []);

          yield* items.upsert(ItemProjection.make({ ...item, repository: Option.some(target) }));
          const reassigned = yield* shown({ ...readerOf("acme/target"), itemKey });
          assert.lengthOf(reassigned, 1);
        }),
      ),
    );

    it.effect("refuses to read a stored entry with details that its type doesn't have", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const log = yield* ActivityLog;
          const details = { approval: false, typo: "lost" };
          yield* log.append({
            ...merged(RepositoryName.make("acme/demo")),
            event: { type: "run.opened", details },
          });
          const error = yield* log.page(latest).pipe(Effect.flip);
          assert.include(String(error.cause), "typo");
        }),
      ),
    );

    it.live("logs every closing of a run that failed, was retried, and failed again", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const log = yield* ActivityLog;
          const runId = RunId.make("closed-twice");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          yield* failWith(
            runId,
            InfraFailure.make({ message: "The worker went away", cause: new Error("gone") }),
          );
          yield* failWith(runId, AgentFailure.make({ message: "The agent stopped" }));
          yield* store.retry(
            runId,
            RetryRequest.make({ requestedBy: Option.some(member), amendment: Option.none() }),
            Option.none(),
          );
          yield* failWith(runId, AgentFailure.make({ message: "The agent stopped again" }));
          const { task, agent } = lifecycleSubmission;
          yield* store.retry(
            runId,
            RetryRequest.make({
              requestedBy: Option.some(member),
              amendment: Option.some(AttemptContext.make({ task, agent })),
            }),
            Option.none(),
          );

          const { entries } = yield* log.page({ ...oldestFirst, run: Option.some(runId) });
          const started = (number: number) => [
            "attempt.started",
            { number, worker: "local", harness: "claude" },
          ];
          const closed = [
            "run.closed",
            { state: "Failed", outcome: null, failure: "AgentFailure", fixRun: null },
          ];
          assert.deepStrictEqual(
            entries.map(({ event }) => [event.type, event.details]),
            [
              ["run.opened", { approval: false }],
              started(1),
              ["attempt.failed", { number: 1, failure: "InfraFailure" }],
              started(2),
              closed,
              ["run.retried", { edited: false }],
              started(3),
              closed,
              ["run.retried", { edited: true }],
            ],
          );
          const failed = yield* log.page({ ...latest, failed: Option.some(true) });
          assert.deepStrictEqual(types(failed.entries), [
            "run.closed",
            "run.closed",
            "attempt.failed",
          ]);
          const retries = entries.filter(({ event }) => event.type === "run.retried");
          const byMember = Option.some({ kind: "member" as const, name: member });
          assert.deepStrictEqual(
            retries.map(({ actor }) => actor),
            [byMember, byMember],
          );
        }),
      ),
    );

    it.effect(
      "fills a page with visible entries and never returns one of a hidden repository",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const log = yield* ActivityLog;
            const loops = yield* LoopControl;
            const visible = RepositoryName.make("Acme/Visible");
            const hidden = RepositoryName.make("acme/hidden");
            for (const repository of [visible, hidden, visible, hidden, visible, hidden])
              yield* log.append(merged(repository));
            yield* loops
              .pause(LoopName.make("acme/implement"))
              .pipe(Effect.provideService(ActingMember, Option.some(member)));

            const scope = {
              _tag: "Repositories",
              // GitHub names ignore case, and so must the rule of who reads what.
              repositories: [RepositoryName.make("acme/visible")],
            } as const;
            const page = yield* log.page({ ...latest, scope, limit: 2 });
            assert.deepStrictEqual(
              page.entries.map(({ sequence }) => sequence),
              [5, 3],
            );
            assert.strictEqual(page.more, true);
            const rest = yield* log.page({
              ...latest,
              scope,
              limit: 2,
              cursor: { _tag: "Before", sequence: ActivitySequence.make(3) },
            });
            assert.deepStrictEqual(
              rest.entries.map(({ sequence }) => sequence),
              [1],
            );
            assert.strictEqual(rest.more, false);

            const project = {
              ...latest,
              project: Option.some({ name: "acme", repositories: [visible] }),
            };
            const ofProject = yield* log.page(project);
            assert.deepStrictEqual(types(ofProject.entries), [
              "loop.paused",
              "item.merged",
              "item.merged",
              "item.merged",
            ]);
            assert.deepStrictEqual(
              ofProject.entries[0]?.actor,
              Option.some({ kind: "member", name: member }),
            );
            // The loop's entry has no repository, so only a reader of the instance sees it.
            const ofMember = yield* log.page({ ...project, scope });
            assert.deepStrictEqual(types(ofMember.entries), [
              "item.merged",
              "item.merged",
              "item.merged",
            ]);
          }),
        ),
    );

    it.effect("pages without gaps or repeats while new entries arrive", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const log = yield* ActivityLog;
          const repository = RepositoryName.make("acme/demo");
          const append = log.append(merged(repository));
          yield* Effect.repeat(append, { times: 4 });
          const newest = yield* log.page({ ...latest, limit: 2 });
          yield* append;
          const older = yield* log.page({
            ...latest,
            limit: 2,
            cursor: { _tag: "Before", sequence: ActivitySequence.make(4) },
          });
          const sequences = (entries: ReadonlyArray<ActivityEntry>) =>
            entries.map(({ sequence }) => Number(sequence));
          assert.deepStrictEqual(
            [...sequences(newest.entries), ...sequences(older.entries)],
            [5, 4, 3, 2],
          );

          // A follower asks for what comes after the last entry it has, whenever that was stored.
          const after = (sequence: number) =>
            log.page({
              ...latest,
              limit: 2,
              cursor: { _tag: "After", sequence: ActivitySequence.make(sequence) },
            });
          const [followed] = yield* Effect.all([after(4), Effect.repeat(append, { times: 3 })], {
            concurrency: "unbounded",
          });
          const collected = sequences(followed.entries);
          let last = collected.at(-1) ?? 4;
          for (let page = yield* after(last); page.entries.length > 0; page = yield* after(last)) {
            collected.push(...sequences(page.entries));
            last = collected.at(-1) ?? last;
          }
          assert.deepStrictEqual(collected, [5, 6, 7, 8, 9, 10]);
        }),
      ),
    );

    it.live("keeps one merge entry, with the member, for a merge that GitHub reports later", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const item = storedItem("merged-pull-request", Option.some(lifecycleSubmission.repository));
        const fromGitHub = eventsOfItems([
          itemEvent({ type: "item.merged", details: {} }, mergedOnceKey(item.itemKey)),
        ]);
        yield* Effect.gen(function* () {
          const merges = yield* PullRequestMerges;
          const items = yield* ItemProjectionWriter;
          const log = yield* ActivityLog;
          yield* merges.record(
            PullRequestMergeRecord.make({
              repository: lifecycleSubmission.repository,
              itemKey: item.itemKey,
              pullRequest: PullRequestNumber.make(42),
              head: CommitSha.make("a".repeat(40)),
              commit: CommitSha.make("b".repeat(40)),
              method: "squash",
              mergedBy: member,
              mergedAt: at,
            }),
          );
          const stored = yield* items.upsert(item);
          assert.strictEqual(stored, true);
          const { entries } = yield* log.page(latest);
          const [entry, ...others] = entries;
          assert.deepStrictEqual(others, []);
          assert(entry !== undefined);
          assert.strictEqual(entry.event.type, "item.merged");
          assert.deepStrictEqual(entry.actor, Option.some({ kind: "member", name: member }));
          assert.deepStrictEqual(
            entry.item,
            Option.some({
              stream: item.stream,
              title: "Title of merged-pull-request",
              url: "https://github.com/basaltbytes/usine/pull/42",
            }),
          );
        }).pipe(Effect.provide(fixture.open.pipe(Layer.provide(fromGitHub))));
      }).pipe(Effect.scoped),
    );

    it.effect("sweeps only the entries of events older than 90 days", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const log = yield* ActivityLog;
          const now = yield* DateTime.now;
          const repository = RepositoryName.make("acme/demo");
          for (const days of [91, 89])
            yield* log.append({ ...merged(repository), at: DateTime.subtract(now, { days }) });
          const deleted = yield* log.sweep;
          assert.strictEqual(deleted, 1);
          const { entries } = yield* log.page(latest);
          assert.deepStrictEqual(
            entries.map((entry) => entry.at),
            [DateTime.subtract(now, { days: 89 })],
          );
        }),
      ),
    );
  });
};

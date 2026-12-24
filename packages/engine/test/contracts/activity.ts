import { assert, describe, it } from "@effect/vitest";
import { ActivitySequence } from "@usine/core/activity";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Layer, Option, Result } from "effect";
import {
  ActivityLog,
  type ActivityDraft,
  type ActivityEntry,
  type ActivityQuery,
} from "../../src/activity/activity.ts";
import { RetryRequest } from "../../src/engine/retry.ts";
import {
  ItemActivity,
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "../../src/item-projection/item-projection.ts";
import { LoopControl } from "../../src/loop-control/loop-control.ts";
import {
  PullRequestMergeRecord,
  PullRequestMerges,
} from "../../src/pull-request-merges/pull-request-merges.ts";
import { RunStore } from "../../src/store/store.ts";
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
const failWith = (runId: RunId, failure: AttemptFailure) =>
  Effect.gen(function* () {
    const store = yield* RunStore;
    const started = yield* store.beginAttempt(
      runId,
      WorkerName.make("local"),
      "local",
      Option.none(),
    );
    assert(started._tag === "AttemptStarted");
    yield* store.finishAttempt(
      started.execution.attempt,
      Result.fail(failure),
      "UnlessUnmatched",
      noGreenLabels,
    );
  });

export const activityContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} ActivityLog contract`, () => {
    it.live("leaves no entry when the change that it records rolls back", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const log = yield* ActivityLog;
          const failures = yield* WriteFailures;
          const runId = RunId.make("rolled-back");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const allow = yield* failures.rejectAttemptInsert;
          yield* store
            .beginAttempt(runId, WorkerName.make("local"), "local", Option.none())
            .pipe(Effect.flip);
          const during = yield* log.page(oldestFirst);
          assert.deepStrictEqual(types(during.entries), ["run.opened"]);
          yield* allow;
          yield* store.beginAttempt(runId, WorkerName.make("local"), "local", Option.none());
          const after = yield* log.page(oldestFirst);
          assert.deepStrictEqual(types(after.entries), ["run.opened", "attempt.started"]);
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
            ],
          );
          const failed = yield* log.page({ ...latest, failed: Option.some(true) });
          assert.deepStrictEqual(types(failed.entries), [
            "run.closed",
            "run.closed",
            "attempt.failed",
          ]);
          const retried = entries.find(({ event }) => event.type === "run.retried");
          assert.deepStrictEqual(retried?.actor, Option.some({ kind: "member", name: member }));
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
        const item = ItemProjection.make({
          itemKey: ItemKey.make("merged-pull-request"),
          repository: Option.some(lifecycleSubmission.repository),
          source: PluginName.make("github"),
          stream: StreamName.make("github.pr"),
          ordinal: 42,
          contentHash: ItemContentHash.make("merged"),
          payload: { title: "Add the log", url: "https://github.com/basaltbytes/usine/pull/42" },
        });
        const fromGitHub = Layer.succeed(ItemActivity, {
          prepare: () =>
            Effect.succeed(() =>
              Effect.succeed([
                {
                  event: { type: "item.merged", details: {} },
                  at,
                  actor: Option.none(),
                  run: Option.none(),
                  loop: Option.none(),
                  onceKey: Option.some(`merged:${item.itemKey}`),
                },
              ]),
            ),
        });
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
              title: Option.some("Add the log"),
              url: Option.some("https://github.com/basaltbytes/usine/pull/42"),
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

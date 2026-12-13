// @module-tag timing
import { BoundEffect, GITHUB_LABELS } from "@usine/core/effect";
import { ISSUE_INSTRUCTIONS } from "../src/trigger-submission.ts";
import { gitHubHostOverStore } from "./support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { idleCiMonitor } from "./support/ci.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { noCycleBudgets } from "./support/polling.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { AgentFile } from "@usine/config/agent";
import { ConfigFileError, InstancePath } from "@usine/config/file";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopLabelChange, LoopName, LoopOutcome } from "@usine/core/loop";
import { CheckRunName } from "@usine/core/check-run";
import { GitHubLabelName } from "@usine/core/label";
import { Selector } from "@usine/config/selector";
import { UsineConfig } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { InstanceDirectory } from "@usine/core/instance";
import { CursorKey, CursorStore } from "@usine/engine/cursor";
import { RunEngine, Claimed, EnginePersistenceError } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import {
  ItemProjectionReader,
  ItemProjectionWriter,
  type ItemProjection,
} from "@usine/engine/item-projection";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { RunReader } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import type { TriggerCondition } from "@usine/engine/trigger-condition";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import {
  ChangedIssue,
  ChangedPullRequest,
  PullRequestPayload,
  PullRequestSnapshot,
  ContentHash,
  EntityTag,
  type IssuePayload,
  IssueSnapshot,
  PollCursor,
  RepositoryChanges,
  RepositoryLabel,
  RepositoryLabelCatalog,
  RepositoryLabelColor,
  RepositoryLabelName,
  RepositoryLabelsNotModified,
  RepositoryNotModified,
  GitHubItemNotFoundError,
  GitHubPolling,
} from "@usine/github/polling";
import {
  Context,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import type { PluginError } from "@usine/plugin";
import { type PolledCycle, TestPolling, testPollingLayer } from "./support/polling.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubSourcesLayer } from "./support/sources.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import {
  alwaysHoldsLayer,
  inertGitHubLabelWriterLayer,
  itemProjectionWriterLayer,
  itemProjectionReaderLayer,
  loopControlLayer,
  memoryCursorStore,
  pollingTestLayer,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
  baseBranches,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const watchedRepository = RepositoryName.make("basaltbytes/usine");
const emptyLabelCatalog = RepositoryLabelCatalog.make({
  entityTag: Option.none(),
  labels: [],
});

const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [
    { name: watchedRepository, tags: ["active"] },
    { name: "basaltbytes/unwatched", tags: ["inactive"] },
  ],
  settings: { ci_poll_interval: 60 },
});

const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
  persona: AgentPersona.make("Implement the issue."),
});

const issueLoop = (name: string) =>
  Effect.gen(function* () {
    return LoopFile.make({
      name: LoopName.make(name),
      trigger: Trigger.make({
        on: issueStream.name,
        if: Source.make(
          'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready")',
        ),
      }),
      selector: Option.some(
        Selector.make({
          repos: Option.some([
            (yield* config).repos[0]?.name ?? assert.fail("missing watched repo"),
          ]),
          tags: Option.none(),
        }),
      ),
      approval: "required",
      step: StepName.make("run"),
      agent: agent.name,
      body: PromptTemplate.make("Implement issue {{ item.number }}."),
    });
  });

const instanceWith = (loops: ReadonlyArray<LoopFile>) =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* config,
      agents: [agent],
      invalidAgents: [],
      loops,
      quarantinedLoops: [],
      warnings: [],
    });
  });

const issuePayload = (labels: ReadonlyArray<string>, number = 28): IssuePayload => ({
  number,
  title: "Polling triggers",
  body: "Build the trigger path.",
  url: "https://github.com/basaltbytes/usine/issues/28",
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-08-30T10:00:00Z",
  updatedAt: "2026-08-30T20:00:00Z",
  closedAt: null,
  author: { login: "PhilDL" },
  issueType: null,
  milestone: null,
  labelEvents: {},
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

interface RemoteState {
  readonly hash: ContentHash;
  readonly payload: IssuePayload;
}

const waitForState = Effect.fn("test.waitForState")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
  tag: "Canceled" | "Running" | "Succeeded" | "Waiting",
) {
  for (let poll = 0; poll < 500; poll += 1) {
    const snapshot = yield* engine.inspect(runId);
    if (snapshot.run.state._tag === tag) return snapshot;
    yield* Effect.sleep("10 millis");
  }
  return yield* Effect.die(`Run ${runId} did not reach ${tag}`);
});

const claimedRun = (cycle: Effect.Success<ReturnType<TestPolling["Service"]["poll"]>>) => {
  const submission = cycle.submissions[0];
  assert(submission !== undefined && submission._tag === "Claimed");
  return submission.runId;
};

const gatedExecutor = Layer.succeed(StepExecutor)({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () => Effect.die("an approval-gated test run must not reserve a worker"),
  execute: () => Effect.die("an approval-gated test run must not start an Attempt"),
});

const runtimeLayer = (
  directory: InstanceDirectory,
  github: GitHubPolling["Service"],
  executor: Layer.Layer<StepExecutor> = gatedExecutor,
  condition: Layer.Layer<TriggerCondition> = alwaysHoldsLayer,
  labels: Layer.Layer<LoopEffects> = LoopEffects.none,
) => {
  const engine = localEngineLayer(directory).pipe(
    Layer.provide(catalogPools),
    Layer.provide(executor),
    Layer.provide(condition),
    Layer.provide(labels),
  );
  const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
  const dependencies = Layer.mergeAll(
    appIdentityKind,
    engine,
    celWithStreams,
    parser,
    inertGitHubLabelWriterLayer,
    inertGitHubLabelWriterLayer,
    Layer.succeed(GitHubPolling, github),
  );
  return Layer.merge(
    dependencies,
    testPollingLayer().pipe(
      Layer.provide(gitHubHostOverStore),
      Layer.provide(intakeLayer),
      Layer.provide(idleCiMonitor),
      Layer.provide(dependencies),
    ),
  );
};

describe("TestPolling", () => {
  it.live.each([true, false])(
    "two shared loops on one label (remove at start %s)",
    (removeAtStart) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* fs.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-shared-label-",
        });
        const directory = InstanceDirectory.make(path);
        const loops = yield* Effect.forEach(["walkthrough", "ticket"], (name) =>
          issueLoop(name).pipe(
            Effect.map((loop) =>
              LoopFile.make({
                ...loop,
                item: "shared",
                trigger: Trigger.make({
                  on: issueStream.name,
                  label: [GitHubLabelName.make("ready")],
                  without: [GitHubLabelName.make(`${name}-done`)],
                }),
              }),
            ),
          ),
        );
        const instance = yield* instanceWith(loops);
        const remote = new Set(["ready"]);
        const at = DateTime.makeUnsafe("2026-08-30T20:00:00Z");
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          changes: (_repository, cursor) =>
            Effect.succeed(
              RepositoryChanges.make({
                cursor,
                items: [ChangedIssue.make({ number: 28, updatedAt: at })],
                backlog: false,
                nextPollAt: Option.none(),
              }),
            ),
          labels: () => Effect.succeed(emptyLabelCatalog),
          snapshot: () =>
            Effect.succeed(
              IssueSnapshot.make({
                payload: issuePayload([...remote]),
                contentHash: ContentHash.make(
                  createHash("sha256")
                    .update(jsonKey([...remote]))
                    .digest("hex"),
                ),
              }),
            ),
        };
        const labels = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          outcomes: () =>
            Effect.succeedSome({ done: LoopOutcome.make({ when: "The work is complete." }) }),
          declared: (run, context, deferred) => {
            const change =
              removeAtStart && context.moment === "start"
                ? { remove: ["ready"] }
                : !removeAtStart && context.moment === "outcome"
                  ? { add: [`${run.loop}-done`] }
                  : undefined;
            return Effect.succeedSome(
              deferred || change === undefined
                ? []
                : [
                    {
                      bound: BoundEffect.make({
                        effect: GITHUB_LABELS,
                        target: Option.none(),
                        args: change,
                      }),
                      idempotent: true,
                      refusal: Option.none(),
                    },
                  ],
            );
          },
          apply: (bound) =>
            Effect.gen(function* () {
              const change = yield* Schema.decodeUnknownEffect(LoopLabelChange)(bound.args).pipe(
                Effect.orDie,
              );
              for (const added of change.add) remote.add(added);
              for (const removed of change.remove) remote.delete(removed);
            }),
        });
        const executor = Layer.effect(
          StepExecutor,
          Effect.map(StepExecutor, (base) =>
            StepExecutor.of({
              ...base,
              reserve: () =>
                Effect.succeed({
                  worker: WorkerName.make("local"),
                  kind: "local",
                  release: Effect.void,
                }),
              execute: () =>
                Effect.succeed(
                  StepCompletion.fromResult(StepResult.make({ message: "Done", facts: [] })),
                ),
            }),
          ),
        ).pipe(Layer.provide(gatedExecutor));
        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const engine = yield* RunEngine;
          const [first, second] = (yield* polling.poll(instance)).submissions;
          assert(first?._tag === "Claimed" && second?._tag === "Claimed");
          const approve = (id: RunId) =>
            engine.approve(
              id,
              Event.make({
                id: EventId.make(id),
                dedupKey: DedupKey.make(id),
                payload: {},
                receivedAt: at,
              }),
              ApprovalSource.make({ channel: "ui", approver: Option.none() }),
            );
          yield* waitForState(engine, first.runId, "Waiting");
          yield* waitForState(engine, second.runId, "Waiting");
          yield* approve(first.runId);
          yield* waitForState(engine, first.runId, "Succeeded");
          if (removeAtStart) {
            const cycle = yield* polling.poll(instance);
            assert.strictEqual(cycle.revokedRuns, 1);
            const revoked = yield* engine.inspect(second.runId);
            assert(revoked.run.state._tag === "Canceled");
            assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
            assert.isEmpty(revoked.attempts);
          } else {
            yield* approve(second.runId);
            yield* waitForState(engine, second.runId, "Succeeded");
            assert.sameMembers([...remote], ["ready", "walkthrough-done", "ticket-done"]);
            assert.isEmpty((yield* polling.poll(instance)).submissions);
          }
        }).pipe(
          Effect.provide(runtimeLayer(directory, github, executor, alwaysHoldsLayer, labels)),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("refreshes legacy PR bases once across restarts and reacts to base branch moves", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-mergeability-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const loop = LoopFile.make({
        ...(yield* issueLoop("rebase-pr")),
        trigger: Trigger.make({
          on: pullRequestStream.name,
          if: Source.make('item.state == "OPEN" && item.mergeable == "CONFLICTING"'),
        }),
      });
      const instance = yield* instanceWith([loop]);
      const base = baseBranches();
      const remote = new Map([
        [28, { state: "OPEN", mergeable: "MERGEABLE", headRefOid: "a".repeat(40) }],
        [29, { state: "OPEN", mergeable: "MERGEABLE", headRefOid: "b".repeat(40) }],
      ]);
      let recordBase = false;
      let detected = [28, 29];
      let detections = 0;
      const fetched: Array<number> = [];
      const fetchedDuring = Effect.fn("test.fetchedDuring")(function* (
        poll: Effect.Effect<PolledCycle, PluginError>,
      ) {
        fetched.length = 0;
        const cycle = yield* poll;
        assert.deepStrictEqual(cycle.failures, []);
        return { cycle, fetched: [...fetched].sort() };
      });
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: base.baseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        labels: () => Effect.succeed(emptyLabelCatalog),
        changes: (_repository, cursor) =>
          Effect.sync(() => {
            const numbers = detected;
            detected = [];
            if (numbers.length === 0) {
              return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
            }
            detections += 1;
            return RepositoryChanges.make({
              cursor: PollCursor.make({
                entityTag: Option.some(EntityTag.make(`W/"changes-${detections}"`)),
                watermark: Option.some(DateTime.makeUnsafe("2026-08-30T20:00:00Z")),
              }),
              items: numbers.map((number) =>
                ChangedPullRequest.make({
                  number,
                  updatedAt: DateTime.makeUnsafe(`2026-08-30T20:00:0${detections}Z`),
                }),
              ),
              backlog: false,
              nextPollAt: Option.none(),
            });
          }),
        snapshot: (_repository, item) =>
          Effect.gen(function* () {
            fetched.push(item.number);
            const pullRequest = remote.get(item.number) ?? assert.fail("unknown pull request");
            const decodedValue16 = jsonKey([item.number, pullRequest, recordBase]);
            const comparisonBase: Pick<typeof PullRequestPayload.Encoded, "baseRefOid"> = recordBase
              ? { baseRefOid: "c".repeat(40) }
              : {};
            return PullRequestSnapshot.make({
              contentHash: ContentHash.make(
                createHash("sha256").update(decodedValue16).digest("hex"),
              ),
              payload: yield* Schema.decodeEffect(PullRequestPayload)({
                ...issuePayload([], item.number),
                ...pullRequest,
                mergeStateStatus: "UNKNOWN",
                isDraft: false,
                merged: pullRequest.state === "MERGED",
                mergedAt: null,
                baseRefName: "main",
                ...comparisonBase,
                headRefName: `feature-${item.number}`,
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                reviewDecision: null,
                statusCheckRollup: null,
                reviewThreads: { totalCount: 0, nodes: [] },
                reviewRequests: { totalCount: 0, nodes: [] },
                reviews: { totalCount: 0, nodes: [] },
                closingIssuesReferences: { totalCount: 0, nodes: [] },
              }),
            });
          }).pipe(
            Effect.mapError((cause) =>
              Schema.isSchemaError(cause)
                ? InvalidGitHubResponseError.make({
                    operation: "fetch-pull-request-snapshot",
                    message: "Invalid snapshot fixture",
                    detail: cause.message,
                  })
                : cause,
            ),
          ),
      };
      const update = (number: number, fields: { state?: string; mergeable?: string }) => {
        const current = remote.get(number) ?? assert.fail("unknown pull request");
        remote.set(number, { ...current, ...fields });
      };
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const initial = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(initial.fetched, [28, 29]);
        // The first read of the base branch head can't prove the branch stood still since the
        // last fetch, so both pull requests are fetched again once.

        assert.deepStrictEqual((yield* fetchedDuring(polling.poll(instance))).fetched, [28, 29]);

        assert.deepStrictEqual((yield* fetchedDuring(polling.poll(instance))).fetched, []);
        const cursors = yield* CursorStore;
        const key = CursorKey.make(`plugin:github:poll:${watchedRepository}`);
        const stored = yield* cursors.read(key, Schema.Record(Schema.String, Schema.Json));
        assert(Option.isSome(stored));
        const entries = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Record(Schema.String, Schema.Json)),
        )(stored.value.openPullRequests);
        yield* cursors.write(key, Schema.Json, {
          ...stored.value,
          openPullRequests: entries.map((entry) => {
            const legacy = { ...entry };
            delete legacy.changesRefreshed;
            return legacy;
          }),
        });
        recordBase = true;
      }).pipe(Effect.provide(runtimeLayer(directory, github)));

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const items = yield* ItemProjectionReader;
        const upgraded = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(upgraded.fetched, [28, 29]);
        const projections = yield* items.list(watchedRepository, { limit: 10 });
        assert.strictEqual(
          projections.find(({ ordinal }) => ordinal === 28)?.payload.baseRefOid,
          "c".repeat(40),
        );
      }).pipe(Effect.provide(runtimeLayer(directory, github)));

      // Rebuild the entire runtime: the refresh, open pull requests, and base heads are durable.
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const engine = yield* RunEngine;
        const items = yield* ItemProjectionReader;
        assert.deepStrictEqual((yield* fetchedDuring(polling.poll(instance))).fetched, []);
        const mergeableOf = Effect.fn("test.mergeableOf")(function* (number: number) {
          const projections = yield* items.list(watchedRepository, { limit: 10 });
          return projections.find((projection) => projection.ordinal === number)?.payload.mergeable;
        });

        // Merging #29 moves main; GitHub recomputes #28's mergeability lazily.
        update(29, { state: "MERGED" });
        update(28, { mergeable: "UNKNOWN" });
        base.move();
        detected = [29];
        const merged = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(merged.fetched, [28, 29]);
        assert.strictEqual(merged.cycle.submissions.length, 0);

        update(28, { mergeable: "CONFLICTING" });
        const conflict = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(conflict.fetched, [28]);
        assert.strictEqual(conflict.cycle.submissions.length, 1);
        // A refresh is not a detected change: idle polls must not look busy.
        assert.strictEqual(conflict.cycle.changedItems, 0);
        const run = claimedRun(conflict.cycle);
        yield* waitForState(engine, run, "Waiting");
        const mergeability = yield* mergeableOf(28);
        assert.strictEqual(mergeability, "CONFLICTING");

        const settled = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(settled.fetched, []);
        assert.strictEqual(settled.cycle.submissions.length, 0);

        // A push to the branch resolves the conflict and updates the pull request.
        update(28, { mergeable: "MERGEABLE" });
        detected = [28];
        const fixed = yield* fetchedDuring(polling.poll(instance));
        assert.deepStrictEqual(fixed.fetched, [28]);
        assert.strictEqual(fixed.cycle.revokedRuns, 1);
        yield* waitForState(engine, run, "Canceled");
        const currentMergeability = yield* mergeableOf(28);
        assert.strictEqual(currentMergeability, "MERGEABLE");

        update(28, { state: "CLOSED" });
        detected = [28];

        assert.deepStrictEqual((yield* fetchedDuring(polling.poll(instance))).fetched, [28]);
        const reads = base.reads.length;

        assert.deepStrictEqual((yield* fetchedDuring(polling.poll(instance))).fetched, []);
        assert.strictEqual(base.reads.length, reads);
      }).pipe(Effect.provide(runtimeLayer(directory, github)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("drops an open pull request GitHub no longer has and revokes its unstarted Run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-missing-pr-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const instance = yield* instanceWith([
        LoopFile.make({
          ...(yield* issueLoop("review-pr")),
          trigger: Trigger.make({
            on: pullRequestStream.name,
            if: Source.make('item.state == "OPEN"'),
          }),
        }),
      ]);
      let gone = false;
      let fetches = 0;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        labels: () => Effect.succeed(emptyLabelCatalog),
        changes: (repository, cursor) =>
          Effect.succeed(
            repository === watchedRepository && Option.isNone(cursor.entityTag)
              ? RepositoryChanges.make({
                  cursor: PollCursor.make({
                    entityTag: Option.some(EntityTag.make('W/"unchanged"')),
                    watermark: Option.some(DateTime.makeUnsafe("2026-08-30T20:00:00Z")),
                  }),
                  items: [
                    ChangedPullRequest.make({
                      number: 28,
                      updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
                    }),
                  ],
                  backlog: false,
                  nextPollAt: Option.none(),
                })
              : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() }),
          ),
        snapshot: (repository, item) =>
          Effect.suspend(() =>
            Effect.gen(function* () {
              fetches += 1;
              return yield* gone
                ? Effect.fail(
                    GitHubItemNotFoundError.make({
                      operation: "fetch-pull-request-snapshot",
                      item: item.number,
                      message: `GitHub has no pull request ${item.number} in ${repository}`,
                    }),
                  )
                : Effect.succeed(
                    PullRequestSnapshot.make({
                      contentHash: ContentHash.make("a".repeat(64)),
                      payload: yield* Schema.decodeEffect(PullRequestPayload)({
                        ...issuePayload([]),
                        mergeable: "MERGEABLE",
                        mergeStateStatus: "CLEAN",
                        isDraft: false,
                        merged: false,
                        mergedAt: null,
                        baseRefName: "main",
                        headRefName: "feature",
                        headRefOid: "a".repeat(40),
                        additions: 1,
                        deletions: 0,
                        changedFiles: 1,
                        reviewDecision: null,
                        statusCheckRollup: null,
                        reviewThreads: { totalCount: 0, nodes: [] },
                        reviewRequests: { totalCount: 0, nodes: [] },
                        reviews: { totalCount: 0, nodes: [] },
                        closingIssuesReferences: { totalCount: 0, nodes: [] },
                      }),
                    }),
                  );
            }),
          ).pipe(
            Effect.mapError((cause) =>
              Schema.isSchemaError(cause)
                ? InvalidGitHubResponseError.make({
                    operation: "fetch-pull-request-snapshot",
                    message: "Invalid snapshot fixture",
                    detail: cause.message,
                  })
                : cause,
            ),
          ),
      };
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const engine = yield* RunEngine;
        const items = yield* ItemProjectionReader;
        const pollResult = yield* polling.poll(instance);
        const run = claimedRun(pollResult);
        yield* waitForState(engine, run, "Waiting");
        const [observed] = yield* items.list(watchedRepository, { limit: 10 });
        assert(observed !== undefined && Option.isNone(observed.goneAt));

        gone = true;
        const dropped = yield* polling.poll(instance);
        assert.deepStrictEqual(dropped.failures, []);
        const revoked = yield* waitForState(engine, run, "Canceled");
        assert(revoked.run.state._tag === "Canceled");
        assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
        // The Board reads the dropped pull request as gone, with its last payload kept.
        const [dropped28] = yield* items.list(watchedRepository, { limit: 10 });
        assert(dropped28 !== undefined && Option.isSome(dropped28.goneAt));
        assert.strictEqual(dropped28.payload.state, "OPEN");

        // The cursor no longer has the pull request, so it isn't fetched again.
        const after = yield* polling.poll(instance);
        assert.deepStrictEqual(after.failures, []);
        assert.strictEqual(fetches, 2);
      }).pipe(Effect.provide(runtimeLayer(directory, github)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("opens exactly one finish Run when the finisher pushes before it relabels", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-finisher-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const loop = LoopFile.make({
        ...(yield* issueLoop("finish-pr")),
        trigger: Trigger.make({
          on: pullRequestStream.name,
          if: Source.make(
            'item.state == "OPEN" && !item.labels.nodes.exists(label, label.name == "ready-to-merge") && item.labels.nodes.exists(label, label.name == "review-passed")',
          ),
        }),
        approval: "none",
        body: PromptTemplate.make("Finish pull request {{ item.number }}."),
      });
      const instance = yield* instanceWith([loop]);
      // The PR as GitHub reports it; the finisher Run mutates it mid-flight.
      const remote = { head: "a", labels: ["review-passed"] };
      let snapshots = 0;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        labels: () => Effect.succeed(emptyLabelCatalog),
        changes: (repository, cursor) =>
          Effect.succeed(
            repository === watchedRepository
              ? RepositoryChanges.make({
                  cursor,
                  items: [
                    ChangedPullRequest.make({
                      number: 162,
                      updatedAt: DateTime.makeUnsafe("2026-09-18T04:08:10Z"),
                    }),
                  ],
                  backlog: false,
                  nextPollAt: Option.none(),
                })
              : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() }),
          ),
        snapshot: () =>
          Effect.gen(function* () {
            snapshots += 1;
            const relabeled = remote.labels.includes("ready-to-merge");
            return PullRequestSnapshot.make({
              contentHash: ContentHash.make(`${remote.head}${relabeled ? "f" : "0"}`.repeat(32)),
              payload: yield* Schema.decodeEffect(PullRequestPayload)({
                ...issuePayload(remote.labels, 162),
                state: "OPEN",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                merged: false,
                mergedAt: null,
                baseRefName: "main",
                headRefName: "fix/162",
                headRefOid: remote.head.repeat(40),
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                reviewDecision: null,
                statusCheckRollup: null,
                reviewThreads: { totalCount: 0, nodes: [] },
                reviewRequests: { totalCount: 0, nodes: [] },
                reviews: { totalCount: 0, nodes: [] },
                closingIssuesReferences: { totalCount: 0, nodes: [] },
              }),
            });
          }).pipe(
            Effect.mapError((cause) =>
              Schema.isSchemaError(cause)
                ? InvalidGitHubResponseError.make({
                    operation: "fetch-pull-request-snapshot",
                    message: "Invalid snapshot fixture",
                    detail: cause.message,
                  })
                : cause,
            ),
          ),
      };
      const finishing = yield* Deferred.make<void>();
      let executions = 0;
      const executor = Layer.succeed(StepExecutor)({
        workers: Effect.succeed([WorkerName.make("local")]),
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        recover: () => Effect.succeed("found" as const),
        intervene: () => Effect.void,
        interrupt: () => Effect.void,
        occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
        sweep: Effect.void,
        discard: () => Effect.void,
        reserve: () =>
          Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
        execute: () =>
          Effect.gen(function* () {
            executions += 1;
            if (executions > 1) return yield* Effect.die("a second finish Run must not start");
            yield* Deferred.await(finishing);
            return StepCompletion.fromResult(StepResult.make({ message: "Finished", facts: [] }));
          }),
      });
      const condition = triggerConditionLayer.pipe(
        Layer.provide(itemProjectionReaderLayer),
        Layer.provide(CiFixRecheck.layer),
        Layer.provide(gitHubSourcesLayer),
        Layer.provide(appIdentityKind),
        Layer.provide(Layer.succeed(GitHubPolling, github)),
        Layer.provide(celWithStreams),
        Layer.provide(fixedInstanceLayer(instance)),
      );

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const engine = yield* RunEngine;
        const reader = yield* RunReader;
        const decodedValue15 = jsonKey(["github", watchedRepository, 162]);
        const itemKey = ItemKey.make(decodedValue15);

        const reviewPassed = yield* polling.poll(instance);
        const finishRun = claimedRun(reviewPassed);
        yield* waitForState(engine, finishRun, "Running");

        // The finisher pushes its fix; the poll between the push and the
        // relabel sees new content with review-passed still set.
        remote.head = "b";
        const pushed = yield* polling.poll(instance);
        assert.strictEqual(pushed.submissions[0]?._tag, "Queued");

        // The finisher relabels and exits before the next poll.
        remote.labels = ["ready-to-merge"];
        const beforeClose = snapshots;
        yield* Deferred.succeed(finishing, undefined);
        yield* waitForState(engine, finishRun, "Succeeded");
        for (let poll = 0; poll < 500 && snapshots === beforeClose; poll += 1) {
          yield* Effect.sleep("10 millis");
        }
        // The queued Event was re-checked against the relabeled PR, not opened.
        assert.strictEqual(snapshots, beforeClose + 1);

        const relabeled = yield* polling.poll(instance);
        assert.strictEqual(relabeled.submissions.length, 0);
        assert.strictEqual(relabeled.revokedRuns, 0);
        const runs = yield* reader.forItems([itemKey]);
        assert.deepStrictEqual(
          runs.map(({ run }) => run.id),
          [finishRun],
        );
        assert.strictEqual(executions, 1);
      }).pipe(Effect.provide(runtimeLayer(directory, github, executor, condition)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "opens a walkthrough Run for a merged pull request that needs one and removes the label",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-walkthrough-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const check = CheckRunName.make("usine/walkthrough");
        const loop = LoopFile.make({
          ...(yield* issueLoop("walkthrough")),
          trigger: Trigger.make({
            on: pullRequestStream.name,
            if: Source.make(
              '!item.isDraft && item.changedFiles > 0 && item.labels.nodes.exists(label, label.name == "needs-walkthrough")',
            ),
          }),
          approval: "none",
          permissions: "read",
          check: Option.some(check),
          body: PromptTemplate.make("Write the walkthrough of {{ item.headRefOid }}."),
        });
        const instance = yield* instanceWith([loop]);
        const remote = { labels: ["ready-to-merge", "needs-walkthrough"] };
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          labels: () => Effect.succeed(emptyLabelCatalog),
          changes: (repository, cursor) =>
            Effect.succeed(
              repository === watchedRepository
                ? RepositoryChanges.make({
                    cursor,
                    items: [
                      ChangedPullRequest.make({
                        number: 171,
                        updatedAt: DateTime.makeUnsafe("2026-12-05T04:08:10Z"),
                      }),
                    ],
                    backlog: false,
                    nextPollAt: Option.none(),
                  })
                : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() }),
            ),
          snapshot: () =>
            Effect.gen(function* () {
              return PullRequestSnapshot.make({
                contentHash: ContentHash.make(
                  `${remote.labels.includes("needs-walkthrough") ? "a" : "b"}`.repeat(64),
                ),
                payload: yield* Schema.decodeEffect(PullRequestPayload)({
                  ...issuePayload(remote.labels, 171),
                  state: "MERGED",
                  mergeable: "UNKNOWN",
                  mergeStateStatus: "UNKNOWN",
                  isDraft: false,
                  merged: true,
                  mergedAt: "2026-12-05T04:00:00Z",
                  baseRefName: "main",
                  headRefName: "feat/171",
                  headRefOid: "c".repeat(40),
                  additions: 3,
                  deletions: 1,
                  changedFiles: 2,
                  reviewDecision: null,
                  statusCheckRollup: null,
                  reviewThreads: { totalCount: 0, nodes: [] },
                  reviewRequests: { totalCount: 0, nodes: [] },
                  reviews: { totalCount: 0, nodes: [] },
                  closingIssuesReferences: { totalCount: 0, nodes: [] },
                }),
              });
            }).pipe(Effect.orDie),
        };
        const applied: Array<LoopLabelChange> = [];
        const labels = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (run, context, deferred) =>
            Effect.succeedSome(
              !deferred && run.loop === loop.name && context.moment === "start"
                ? [
                    {
                      bound: BoundEffect.make({
                        effect: GITHUB_LABELS,
                        target: Option.none(),
                        args: { remove: ["needs-walkthrough"] },
                      }),
                      idempotent: true,
                      refusal: Option.none(),
                    },
                  ]
                : [],
            ),
          apply: (bound) =>
            Effect.gen(function* () {
              const change = yield* Schema.decodeUnknownEffect(LoopLabelChange)(bound.args).pipe(
                Effect.orDie,
              );
              applied.push(change);
              const removed = new Set<string>(change.remove);
              remote.labels = remote.labels.filter((label) => !removed.has(label));
            }),
        });
        const executor = Layer.succeed(StepExecutor)({
          workers: Effect.succeed([WorkerName.make("local")]),
          isLive: () => Effect.succeed(false),
          outcome: () => Effect.succeedNone,
          recover: () => Effect.succeed("found" as const),
          intervene: () => Effect.void,
          interrupt: () => Effect.void,
          occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
          sweep: Effect.void,
          discard: () => Effect.void,
          reserve: () =>
            Effect.succeed({
              worker: WorkerName.make("local"),
              kind: "local",
              release: Effect.void,
            }),
          execute: () =>
            Effect.succeed(
              StepCompletion.fromResult(StepResult.make({ message: "Wrote it", facts: [] })),
            ),
        });

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const engine = yield* RunEngine;
          const cycle = yield* polling.poll(instance);
          const runId = claimedRun(cycle);
          const ran = yield* waitForState(engine, runId, "Succeeded");
          assert.deepStrictEqual(ran.check, Option.some(check));
          assert.deepStrictEqual(
            applied.map(({ add, remove }) => ({ add: [...add], remove: [...remove] })),
            [{ add: [], remove: [GitHubLabelName.make("needs-walkthrough")] }],
          );
          assert.deepStrictEqual(remote.labels, ["ready-to-merge"]);
          const after = yield* polling.poll(instance);
          assert.strictEqual(after.submissions.length, 0);
        }).pipe(
          Effect.provide(runtimeLayer(directory, github, executor, alwaysHoldsLayer, labels)),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "waits past poll_interval when GitHub recommends a longer delay, also after a reload",
    () => {
      let changeRequests = 0;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        changes: (_repository, cursor) =>
          Effect.gen(function* () {
            changeRequests += 1;
            const now = yield* Clock.currentTimeMillis;
            return RepositoryNotModified.make({
              cursor,
              nextPollAt: Option.some(DateTime.makeUnsafe(now + 120000)),
            });
          }),
        labels: () => Effect.succeed(emptyLabelCatalog),
        snapshot: () => Effect.die("an unchanged repository has no snapshots"),
      };

      return Effect.gen(function* () {
        const bus = yield* ChangeBus;
        const polling = yield* TestPolling;
        const decodedValue13 = yield* instanceWith([yield* issueLoop("start-dev")]);
        const current = yield* SubscriptionRef.make(decodedValue13);
        const fiber = yield* Effect.forkChild(
          polling.run({
            get: SubscriptionRef.get(current),
            changes: SubscriptionRef.changes(current),
          }),
        );
        yield* Effect.yieldNow;
        assert.strictEqual(changeRequests, 2);
        const journal = yield* bus.open;
        assert.strictEqual(journal.history.length, 0, "an idle poll emits no invalidations");
        yield* TestClock.adjust("30 seconds");
        const decodedValue12 = yield* instanceWith([
          yield* issueLoop("start-dev"),
          yield* issueLoop("triage"),
        ]);
        yield* SubscriptionRef.set(current, decodedValue12);
        yield* TestClock.adjust("89 seconds");
        assert.strictEqual(changeRequests, 2, "a reload does not poll before GitHub's time");
        yield* TestClock.adjust("1 second");
        assert.strictEqual(changeRequests, 4);
        yield* TestClock.adjust("180 seconds");
        assert.strictEqual(changeRequests, 6);

        assert.strictEqual(
          (yield* bus.open).history.length,
          0,
          "five idle minutes with real polls emit no invalidations",
        );
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(pollingTestLayer(github).pipe(Layer.provideMerge(changeBusLayer))),
        Effect.scoped,
      );
    },
  );

  it.effect("keeps a GitHub rate-limit backoff when a reload arrives during it", () => {
    let changeRequests = 0;
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
      changes: () =>
        Effect.suspend(() => {
          changeRequests += 1;
          return Effect.fail(
            GitHubRateLimitError.make({
              operation: "poll-repository-changes",
              retryAt: DateTime.makeUnsafe(90000),
              message: "Wait before retrying",
            }),
          );
        }),
      labels: () => Effect.succeed(emptyLabelCatalog),
      snapshot: () => Effect.die("a rate-limited repository has no snapshots"),
    };

    return Effect.gen(function* () {
      const polling = yield* TestPolling;
      const decodedValue11 = yield* instanceWith([]);
      const current = yield* SubscriptionRef.make(decodedValue11);
      const fiber = yield* Effect.forkChild(
        polling.run({
          get: SubscriptionRef.get(current),
          changes: SubscriptionRef.changes(current),
        }),
      );
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(changeRequests, 2);
      yield* TestClock.adjust("30 seconds");
      const decodedValue10 = yield* instanceWith([yield* issueLoop("start-dev")]);
      yield* SubscriptionRef.set(current, decodedValue10);
      yield* TestClock.adjust("59998 millis");
      assert.strictEqual(changeRequests, 2, "a reload does not cut the backoff short");
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(changeRequests, 4);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(pollingTestLayer(github)));
  });

  it.effect(
    "starts the next cycle as soon as a reload is accepted, with the reloaded instance",
    () =>
      Effect.gen(function* () {
        const polled: Array<string> = [];
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          changes: (repository, cursor) =>
            Effect.sync(() => {
              polled.push(repository);
              return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
            }),
          labels: () => Effect.succeed(emptyLabelCatalog),
          snapshot: () => Effect.die("an unchanged repository has no snapshots"),
        };
        const onlyWatched = LoadedInstance.make({
          ...(yield* instanceWith([])),
          config: UsineConfig.make({
            ...(yield* config),
            repos: (yield* config).repos.slice(0, 1),
          }),
        });

        return yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const current = yield* SubscriptionRef.make(onlyWatched);
          const fiber = yield* Effect.forkChild(
            polling.run({
              get: SubscriptionRef.get(current),
              changes: SubscriptionRef.changes(current),
            }),
          );
          yield* Effect.yieldNow;
          assert.deepStrictEqual(polled, [watchedRepository]);
          yield* TestClock.adjust("10 seconds");
          assert.deepStrictEqual(polled, [watchedRepository]);
          const decodedValue9 = yield* instanceWith([]);
          yield* SubscriptionRef.set(current, decodedValue9);
          yield* TestClock.adjust("1 millis");
          assert.deepStrictEqual(polled, [
            watchedRepository,
            watchedRepository,
            "basaltbytes/unwatched",
          ]);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(pollingTestLayer(github)));
      }),
  );

  it.live(
    "keeps Board Items current for paused Loops and repositories without matching Loops",
    () =>
      Effect.gen(function* () {
        const fixtureConfig = yield* config;
        const fileSystem = yield* FileSystem.FileSystem;
        const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-paused-polling-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const loop = yield* issueLoop("paused-issues");
        const payload = issuePayload(["ready"]);
        const labelReads: Array<string> = [];
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          changes: (_repository, cursor) =>
            Effect.succeed(
              RepositoryChanges.make({
                cursor,
                items: [
                  ChangedIssue.make({
                    number: 28,
                    updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
                  }),
                ],
                backlog: false,
                nextPollAt: Option.none(),
              }),
            ),
          labels: (repository) =>
            Effect.sync(() => {
              labelReads.push(repository);
              return emptyLabelCatalog;
            }),
          snapshot: () =>
            Effect.succeed(
              IssueSnapshot.make({
                payload,
                contentHash: ContentHash.make("a".repeat(64)),
              }),
            ),
        };

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const controls = yield* LoopControl;
          const items = yield* ItemProjectionReader;
          yield* controls.pause(loop.name);
          const decodedValue8 = yield* instanceWith([loop]);
          const cycle = yield* polling.poll(decodedValue8);
          assert.strictEqual(cycle.repositories, 2);
          assert.strictEqual(cycle.changedItems, 2);
          assert.strictEqual(cycle.submissions.length, 0);
          assert.deepStrictEqual(cycle.failures, []);
          // With no unpaused loop on a GitHub stream, the source still reads every repository's
          // items and labels, and the Board, which lists the projections, shows its items.
          assert.deepStrictEqual(
            [...labelReads].sort(),
            fixtureConfig.repos.map(({ name }) => name).sort(),
          );
          for (const repository of fixtureConfig.repos) {
            const projected = yield* items.list(repository.name, { limit: 10 });
            assert.strictEqual(projected.length, 1);
            assert.deepStrictEqual(projected[0]?.payload, payload);
          }
        }).pipe(Effect.provide(runtimeLayer(directory, github)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps firing Loops and advancing the cursor when the label catalog request fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-polling-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const catalogFails = yield* Ref.make(false);
      const hash = yield* Ref.make(ContentHash.make("a".repeat(64)));
      const cursorsSeen = yield* Ref.make<ReadonlyArray<Option.Option<EntityTag>>>([]);
      const cursorsReturned = yield* Ref.make<ReadonlyArray<EntityTag>>([]);
      const labelEntityTagsSeen = yield* Ref.make<ReadonlyArray<Option.Option<EntityTag>>>([]);
      const catalogEntityTag = EntityTag.make('W/"labels"');
      const changed = ChangedIssue.make({
        number: 28,
        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
      });
      const recordFor =
        <A>(repository: RepositoryName, ref: Ref.Ref<ReadonlyArray<A>>) =>
        (value: A) =>
          repository === watchedRepository
            ? Ref.update(ref, (values) => [...values, value])
            : Effect.void;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        changes: (repository, cursor) =>
          Effect.gen(function* () {
            yield* recordFor(repository, cursorsSeen)(cursor.entityTag);

            const entityTag = EntityTag.make(
              `W/"${repository}-${String((yield* Ref.get(cursorsReturned)).length)}"`,
            );
            yield* recordFor(repository, cursorsReturned)(entityTag);
            return RepositoryChanges.make({
              cursor: PollCursor.make({
                entityTag: Option.some(entityTag),
                watermark: Option.some(changed.updatedAt),
              }),
              items: [changed],
              backlog: false,
              nextPollAt: Option.none(),
            });
          }),
        labels: (repository, entityTag) =>
          Effect.gen(function* () {
            yield* recordFor(repository, labelEntityTagsSeen)(entityTag);
            if (yield* Ref.get(catalogFails)) {
              return yield* GitHubApiError.make({
                operation: "list-repository-labels",
                status: Option.some(502),
                message: "label catalog unavailable",
              });
            }
            return RepositoryLabelCatalog.make({
              entityTag: Option.some(catalogEntityTag),
              labels: [
                RepositoryLabel.make({
                  name: RepositoryLabelName.make("ready"),
                  color: RepositoryLabelColor.make("0E8A16"),
                  description: Option.none(),
                }),
              ],
            });
          }),
        snapshot: () =>
          Effect.gen(function* () {
            return IssueSnapshot.make({
              payload: issuePayload(["ready"]),
              contentHash: yield* Ref.get(hash),
            });
          }),
      };
      const context = yield* Layer.build(runtimeLayer(directory, github));
      const polling = Context.get(context, TestPolling);
      const engine = Context.get(context, RunEngine);
      const labels = Context.get(context, RepositoryLabelProjectionReader);
      const instance = yield* instanceWith([yield* issueLoop("start-dev")]);

      const healthy = yield* polling.poll(instance);
      assert.strictEqual(healthy.failures.length, 0);
      const firstRun = claimedRun(healthy);
      yield* waitForState(engine, firstRun, "Waiting");

      // The item changes while the catalog endpoint is down: the Loop must still fire.
      yield* Ref.set(catalogFails, true);
      yield* Ref.set(hash, ContentHash.make("b".repeat(64)));
      const degraded = yield* polling.poll(instance);
      assert.strictEqual(degraded.changedItems, 2);
      const secondRun = claimedRun(degraded);
      assert.notStrictEqual(secondRun, firstRun);
      yield* waitForState(engine, secondRun, "Waiting");
      assert.deepStrictEqual(degraded.failures, []);

      assert.deepStrictEqual((yield* polling.poll(instance)).failures, []);
      const sustained = yield* polling.poll(instance);
      assert.deepStrictEqual(
        sustained.failures
          .map(({ repository, errorTag }) => ({ repository, errorTag }))
          .sort((left, right) => left.repository.localeCompare(right.repository)),
        [
          { repository: RepositoryName.make("basaltbytes/unwatched"), errorTag: "GitHubApiError" },
          { repository: watchedRepository, errorTag: "GitHubApiError" },
        ],
      );

      // The stored catalog and its ETag are kept after the failed request.
      const retained = yield* labels.get(watchedRepository);
      assert(Option.isSome(retained));
      assert.deepStrictEqual(
        retained.value.labels.map(({ name }) => name),
        ["ready"],
      );

      // The next cycle checks both commit points: the item cursor advanced past the degraded poll,
      // and the catalog ETag is still sent.
      const recovered = yield* polling.poll(instance);
      assert.strictEqual(claimedRun(recovered), secondRun);
      const seen = yield* Ref.get(cursorsSeen);
      const returned = yield* Ref.get(cursorsReturned);
      assert.deepStrictEqual(seen[2], Option.some(returned[1]));

      assert.deepStrictEqual(
        (yield* Ref.get(labelEntityTagsSeen))[2],
        Option.some(catalogEntityTag),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "deduplicates snapshots across restart and emits new Events only for new matching content",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-polling-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const state = yield* Ref.make<RemoteState>({
          hash: ContentHash.make("a".repeat(64)),
          payload: issuePayload(["ready"]),
        });
        const seenCursors = yield* Ref.make<ReadonlyArray<PollCursor>>([]);
        const seenLabelEntityTags = yield* Ref.make<ReadonlyArray<Option.Option<EntityTag>>>([]);
        const seenRepositories = yield* Ref.make<ReadonlyArray<string>>([]);
        const snapshotCalls = yield* Ref.make(0);
        const changed = ChangedIssue.make({
          number: 28,
          updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
        });
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          changes: (repository, cursor) =>
            Effect.gen(function* () {
              yield* Ref.update(seenCursors, (values) => [...values, cursor]);
              yield* Ref.update(seenRepositories, (values) => [...values, repository]);
              return RepositoryChanges.make({
                cursor: PollCursor.make({
                  entityTag: Option.some(EntityTag.make('W/"live"')),
                  watermark: Option.some(changed.updatedAt),
                }),
                items: [changed],
                backlog: false,
                nextPollAt: Option.none(),
              });
            }),
          labels: (_repository, entityTag) =>
            Effect.gen(function* () {
              yield* Ref.update(seenLabelEntityTags, (values) => [...values, entityTag]);
              if (Option.isSome(entityTag)) return RepositoryLabelsNotModified.make();
              return RepositoryLabelCatalog.make({
                entityTag: Option.some(EntityTag.make('W/"labels"')),
                labels: [
                  RepositoryLabel.make({
                    name: RepositoryLabelName.make("unused-repository-label"),
                    color: RepositoryLabelColor.make("5319E7"),
                    description: Option.some("kept for the restart test"),
                  }),
                ],
              });
            }),
          snapshot: () =>
            Effect.gen(function* () {
              yield* Ref.update(snapshotCalls, (count) => count + 1);
              const current = yield* Ref.get(state);
              return IssueSnapshot.make({
                payload: current.payload,
                contentHash: current.hash,
              });
            }),
        };

        const sharedLoop = (name: string) =>
          issueLoop(name).pipe(Effect.map((loop) => LoopFile.make({ ...loop, item: "shared" })));
        const firstInstance = yield* instanceWith([yield* sharedLoop("start-dev")]);
        const firstScope = yield* Scope.make();
        const firstContext = yield* Scope.provide(
          Layer.build(runtimeLayer(directory, github)),
          firstScope,
        );
        const firstPolling = Context.get(firstContext, TestPolling);
        const firstEngine = Context.get(firstContext, RunEngine);
        const firstCursors = Context.get(firstContext, CursorStore);
        const firstLabels = Context.get(firstContext, RepositoryLabelProjectionReader);

        yield* firstCursors.write(
          CursorKey.make(`plugin:github:poll:${watchedRepository}`),
          Schema.Struct({ obsolete: Schema.Boolean }),
          { obsolete: true },
        );

        const coldStart = yield* firstPolling.poll(firstInstance);
        assert.strictEqual(coldStart.repositories, 2);
        assert.strictEqual(coldStart.changedItems, 2);
        const originalRun = claimedRun(coldStart);
        const originalSnapshot = yield* waitForState(firstEngine, originalRun, "Waiting");
        // Ledger rows written before the codec existed must keep matching the
        // keys new polls produce.
        assert.strictEqual(originalSnapshot.itemKey, '["github","basaltbytes/usine",28]');
        assert.strictEqual(originalSnapshot.task, `Implement issue 28.${ISSUE_INSTRUCTIONS}`);
        assert.strictEqual(originalSnapshot.agent.name, "developer");
        assert.strictEqual(originalSnapshot.agent.brain.harness, "codex");
        assert.strictEqual(originalSnapshot.agent.brain.model, "gpt-5.6-sol");
        assert.strictEqual(originalSnapshot.agent.brain.effort, "high");
        assert.strictEqual(originalSnapshot.agent.persona, "Implement the issue.");
        const projectedLabels = yield* firstLabels.get(watchedRepository);
        assert(Option.isSome(projectedLabels));
        assert.deepStrictEqual(
          projectedLabels.value.labels.map(({ name }) => name),
          ["unused-repository-label"],
        );
        const initialCursor = (yield* Ref.get(seenCursors))[0];
        assert(initialCursor !== undefined && Option.isNone(initialCursor.entityTag));

        const duplicate = yield* firstPolling.poll(firstInstance);
        assert.strictEqual(claimedRun(duplicate), originalRun);

        assert.strictEqual((yield* Ref.get(seenLabelEntityTags)).filter(Option.isSome).length, 2);
        yield* Scope.close(firstScope, Exit.void);

        const secondScope = yield* Scope.make();
        const secondContext = yield* Scope.provide(
          Layer.build(runtimeLayer(directory, github)),
          secondScope,
        );
        const secondPolling = Context.get(secondContext, TestPolling);
        const secondEngine = Context.get(secondContext, RunEngine);
        const secondLabels = Context.get(secondContext, RepositoryLabelProjectionReader);

        const restoredLabels = yield* secondLabels.get(watchedRepository);
        assert(Option.isSome(restoredLabels));
        assert.deepStrictEqual(
          restoredLabels.value.labels.map(({ name, color, description }) => [
            name,
            Option.getOrNull(color),
            Option.getOrNull(description),
          ]),
          [["unused-repository-label", "5319E7", "kept for the restart test"]],
        );

        const afterRestart = yield* secondPolling.poll(firstInstance);
        assert.strictEqual(claimedRun(afterRestart), originalRun);

        assert.strictEqual((yield* Ref.get(seenLabelEntityTags)).filter(Option.isSome).length, 4);
        const restoredSnapshot = yield* secondEngine.inspect(originalRun);
        assert.strictEqual(restoredSnapshot.task, `Implement issue 28.${ISSUE_INSTRUCTIONS}`);
        assert.strictEqual(restoredSnapshot.agent.name, "developer");
        const restoredCursors = yield* Ref.get(seenCursors);
        const restartCursor = restoredCursors[2];
        assert(restartCursor !== undefined && Option.isSome(restartCursor.entityTag));

        const expandedInstance = yield* instanceWith([
          yield* sharedLoop("start-dev"),
          yield* sharedLoop("triage-ready"),
        ]);
        const newLoopColdStart = yield* secondPolling.poll(expandedInstance);
        assert.strictEqual(newLoopColdStart.submissions.length, 2);
        assert.strictEqual(claimedRun(newLoopColdStart), originalRun);
        const newLoopRun = newLoopColdStart.submissions[1];
        assert(newLoopRun !== undefined && newLoopRun._tag === "Claimed");
        yield* waitForState(secondEngine, newLoopRun.runId, "Waiting");

        assert.strictEqual(
          (yield* Ref.get(seenCursors)).filter(({ entityTag }) => Option.isNone(entityTag)).length,
          3,
        );

        yield* Ref.set(state, {
          hash: ContentHash.make("b".repeat(64)),
          payload: issuePayload(["ready", "touched"]),
        });
        const labelFlip = yield* secondPolling.poll(expandedInstance);
        assert.strictEqual(labelFlip.submissions.length, 2);
        const flippedRun = claimedRun(labelFlip);
        assert.notStrictEqual(flippedRun, originalRun);
        const flippedSnapshot = yield* waitForState(secondEngine, flippedRun, "Waiting");
        assert.deepStrictEqual(flippedSnapshot.event.payload, issuePayload(["ready", "touched"]));

        yield* Ref.set(state, {
          hash: ContentHash.make("c".repeat(64)),
          payload: issuePayload(["done"]),
        });
        const unmatched = yield* secondPolling.poll(expandedInstance);
        assert.strictEqual(unmatched.submissions.length, 0);
        assert.strictEqual(unmatched.revokedRuns, 2);
        const revoked = yield* waitForState(secondEngine, flippedRun, "Canceled");
        assert.strictEqual(revoked.run.state._tag, "Canceled");
        if (revoked.run.state._tag === "Canceled") {
          assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
        }

        const repositories = yield* Ref.get(seenRepositories);
        assert.strictEqual(repositories.filter((name) => name === watchedRepository).length, 6);
        assert.strictEqual(
          repositories.filter((name) => name === "basaltbytes/unwatched").length,
          6,
        );
        const snapshotCallsState = yield* Ref.get(snapshotCalls);
        assert.strictEqual(snapshotCallsState, 12);
        yield* Scope.close(secondScope, Exit.void);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("isolates one repository's failure from its siblings", () =>
    Effect.gen(function* () {
      const multiConfig = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: "basaltbytes/failing" }, { name: "basaltbytes/healthy" }],
        settings: { ci_poll_interval: 60 },
      });
      const loop = LoopFile.make({
        name: LoopName.make("watch-open"),
        trigger: Trigger.make({ on: issueStream.name, if: Source.make('item.state == "OPEN"') }),
        selector: Option.none(),
        approval: "required",
        step: StepName.make("run"),
        agent: agent.name,
        body: PromptTemplate.make("Implement issue {{ item.number }}."),
      });
      const instance = LoadedInstance.make({
        config: multiConfig,
        agents: [agent],
        invalidAgents: [],
        loops: [loop],
        quarantinedLoops: [],
        warnings: [],
      });
      const changed = ChangedIssue.make({
        number: 7,
        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
      });
      let failing = true;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        changes: (repository, cursor) =>
          repository === "basaltbytes/failing" && failing
            ? Effect.fail(
                GitHubApiError.make({
                  operation: "poll-repository-changes",
                  status: Option.some(500),
                  message: "GitHub returned HTTP status 500",
                }),
              )
            : Effect.succeed(
                RepositoryChanges.make({
                  cursor,
                  items: [changed],
                  backlog: false,
                  nextPollAt: Option.none(),
                }),
              ),
        labels: () => Effect.succeed(emptyLabelCatalog),
        snapshot: () =>
          Effect.succeed(
            IssueSnapshot.make({
              payload: issuePayload([], 7),
              contentHash: ContentHash.make("d".repeat(64)),
            }),
          ),
      };
      const cursors = Layer.succeed(CursorStore)({
        remove: () => Effect.void,
        read: () => Effect.succeedNone,
        write: () => Effect.void,
      });
      const runs = Layer.succeed(RunEngine)({
        awaitingCi: Effect.succeed([]),
        settleCi: () => Effect.void,
        resolveFailure: () => Effect.void,
        pickOutcome: () => Effect.void,
        intervene: () => Effect.void,
        approve: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
        discardLeftovers: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        reconcile: Effect.die("unused"),
        admitCiFixes: Effect.die("unused"),
        drain: Effect.void,
        waitForUpgrade: () => Effect.void,
        cancelUpgrade: Effect.void,
        upgradeDrain: Effect.succeedNone,
        capacityWaits: Effect.succeed([]),
        retry: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
        revoke: () => Effect.succeed([]),
        submit: (submission) =>
          Effect.succeed(
            Claimed.make({
              eventId: submission.event.id,
              runId: RunId.make(`run-${submission.event.id}`),
            }),
          ),
        transcript: () => Effect.die("unused"),
      });
      const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
      const layer = testPollingLayer().pipe(
        Layer.provide(gitHubHostOverStore),
        Layer.provide(intakeLayer),
        Layer.provide(idleCiMonitor),
        Layer.provide(
          Layer.mergeAll(
            appIdentityKind,
            noCycleBudgets,
            cursors,
            itemProjectionWriterLayer,
            itemProjectionReaderLayer,
            repositoryLabelProjectionReaderLayer,
            repositoryLabelProjectionWriterLayer,
            inertGitHubLabelWriterLayer,
            inertGitHubLabelWriterLayer,
            runs,
            celWithStreams,
            parser,
            Layer.succeed(GitHubPolling, github),
            loopControlLayer(),
          ),
        ),
      );

      return yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        // One repository's typed failure never stops its siblings: the cycle
        // reports the failure and the healthy repository still submits.
        const first = yield* polling.poll(instance);
        assert.deepStrictEqual(first.failures, []);
        assert.strictEqual(first.submissions.length, 1);

        assert.deepStrictEqual((yield* polling.poll(instance)).failures, []);
        const cycle = yield* polling.poll(instance);
        assert.strictEqual(cycle.repositories, 2);
        assert.strictEqual(cycle.failures.length, 1);
        assert.strictEqual(cycle.failures[0]?.repository, "basaltbytes/failing");
        assert.strictEqual(cycle.failures[0]?.errorTag, "GitHubApiError");
        assert.strictEqual(cycle.submissions.length, 1);

        // A repository whose poll fails keeps the time its last poll completed.
        failing = false;
        yield* TestClock.adjust("1 minute");

        assert.deepStrictEqual((yield* polling.poll(instance)).failures, []);
        failing = true;
        yield* TestClock.adjust("1 minute");
        const resumed = yield* polling.poll(instance);
        assert.deepStrictEqual(resumed.failures, []);
        // Each full read is reported to the core, which the desk reads, so a repository whose
        // poll fails keeps the time its last poll completed.
        const report = yield* (yield* SourceStatus).report(gitHubPluginName);
        assert.deepStrictEqual(
          [...report.repositories.values()].map(({ repository, completedAt }) => [
            repository,
            Option.getOrNull(Option.map(completedAt, DateTime.formatIso)),
          ]),
          [
            ["basaltbytes/healthy", "1970-01-01T00:02:00.000Z"],
            ["basaltbytes/failing", "1970-01-01T00:01:00.000Z"],
          ],
        );
      }).pipe(Effect.provide(Layer.merge(layer, SourceStatus.layer)));
    }),
  );

  it.effect("retains the cursor until every Item's durable Run decision succeeds", () =>
    Effect.gen(function* () {
      const cursors = memoryCursorStore();
      const projections = new Map<number, ItemProjection>();
      const observedCursors: Array<PollCursor> = [];
      const baseline = PollCursor.make({
        entityTag: Option.some(EntityTag.make('W/"baseline"')),
        watermark: Option.some(DateTime.makeUnsafe("2026-08-30T19:00:00Z")),
      });
      const advanced = PollCursor.make({
        entityTag: Option.some(EntityTag.make('W/"advanced"')),
        watermark: Option.some(DateTime.makeUnsafe("2026-08-30T20:00:00Z")),
      });
      const submitStarted = yield* Deferred.make<void>();
      const revokeStarted = yield* Deferred.make<void>();
      const submitFinished = yield* Deferred.make<void>();
      const allowSubmit = yield* Deferred.make<void>();
      const allowRevoke = yield* Deferred.make<void, EnginePersistenceError>();
      let phase: "baseline" | "interrupted" | "recovered" = "baseline";
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        labels: () => Effect.succeed(emptyLabelCatalog),
        changes: (repository, cursor) =>
          Effect.sync(() => {
            if (repository !== watchedRepository) {
              return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
            }
            observedCursors.push(cursor);
            return RepositoryChanges.make({
              cursor: phase === "baseline" ? baseline : advanced,
              items:
                phase === "baseline"
                  ? []
                  : [28, 29].map((number) =>
                      ChangedIssue.make({
                        number,
                        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
                      }),
                    ),
              backlog: false,
              nextPollAt: Option.none(),
            });
          }),
        snapshot: (_repository, item) =>
          Effect.succeed(
            IssueSnapshot.make({
              payload: issuePayload(item.number === 28 ? ["ready"] : [], item.number),
              contentHash: ContentHash.make("a".repeat(64)),
            }),
          ),
      };
      const runs = Layer.succeed(RunEngine)({
        awaitingCi: Effect.succeed([]),
        settleCi: () => Effect.void,
        resolveFailure: () => Effect.void,
        pickOutcome: () => Effect.void,
        intervene: () => Effect.void,
        approve: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
        discardLeftovers: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        reconcile: Effect.die("unused"),
        admitCiFixes: Effect.die("unused"),
        drain: Effect.void,
        waitForUpgrade: () => Effect.void,
        cancelUpgrade: Effect.void,
        upgradeDrain: Effect.succeedNone,
        capacityWaits: Effect.succeed([]),
        retry: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
        transcript: () => Effect.die("unused"),
        submit: (submission) =>
          Effect.gen(function* () {
            if (phase === "interrupted") {
              yield* Deferred.succeed(submitStarted, undefined);
              yield* Deferred.await(allowSubmit);
              yield* Deferred.succeed(submitFinished, undefined);
            }
            return Claimed.make({ eventId: submission.event.id, runId: RunId.make("submitted") });
          }),
        revoke: () =>
          Effect.gen(function* () {
            if (phase === "interrupted") {
              yield* Deferred.succeed(revokeStarted, undefined);
              yield* Deferred.await(allowRevoke);
            }
            return [RunId.make("revoked")];
          }),
      });
      const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
      const layer = testPollingLayer().pipe(
        Layer.provide(gitHubHostOverStore),
        Layer.provide(intakeLayer),
        Layer.provide(idleCiMonitor),
        Layer.provide(
          Layer.mergeAll(
            appIdentityKind,
            noCycleBudgets,
            Layer.succeed(CursorStore)(cursors.store),
            Layer.succeed(ItemProjectionWriter)({
              upsert: (projection) =>
                Effect.sync(() => {
                  projections.set(projection.ordinal, projection);
                  return true;
                }),
              markGone: () => Effect.die("no Item goes missing in this test"),
            }),
            itemProjectionReaderLayer,
            repositoryLabelProjectionReaderLayer,
            repositoryLabelProjectionWriterLayer,
            inertGitHubLabelWriterLayer,
            runs,
            celWithStreams,
            parser,
            Layer.succeed(GitHubPolling, github),
            loopControlLayer(),
          ),
        ),
      );
      const savedCursor = () =>
        Effect.gen(function* () {
          return (yield* Schema.decodeUnknownEffect(Schema.Struct({ cursor: PollCursor }))(
            cursors.stored.get(`plugin:github:poll:${watchedRepository}`),
          )).cursor;
        });

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const instance = yield* instanceWith([yield* issueLoop("watch-ready")]);
        yield* polling.poll(instance);
        const decodedValue6 = yield* savedCursor();
        assert.deepStrictEqual(decodedValue6, baseline);

        phase = "interrupted";
        const pending = yield* polling.poll(instance).pipe(Effect.forkChild);
        yield* Deferred.await(submitStarted);
        yield* Deferred.await(revokeStarted);
        assert.deepStrictEqual([...projections.keys()].sort(), [28, 29]);
        const decodedValue5 = yield* savedCursor();
        assert.deepStrictEqual(decodedValue5, baseline);
        yield* Deferred.succeed(allowSubmit, undefined);
        yield* Deferred.await(submitFinished);
        const decodedValue4 = yield* savedCursor();
        assert.deepStrictEqual(decodedValue4, baseline);
        yield* Deferred.fail(
          allowRevoke,
          EnginePersistenceError.make({
            operation: "revoke run",
            cause: "storage unavailable",
          }),
        );
        const interrupted = yield* Fiber.join(pending);
        // The intake's failure reaches the source as a `PluginError`.
        assert.strictEqual(interrupted.failures[0]?.errorTag, "PluginError");
        const decodedValue3 = yield* savedCursor();
        assert.deepStrictEqual(decodedValue3, baseline);

        phase = "recovered";
        const recovered = yield* polling.poll(instance);
        assert.deepStrictEqual(recovered.failures, []);
        assert.strictEqual(recovered.submissions.length, 1);
        assert.strictEqual(recovered.revokedRuns, 1);
        const decodedValue2 = yield* savedCursor();
        assert.deepStrictEqual(decodedValue2, advanced);
        assert.deepStrictEqual(observedCursors, [PollCursor.empty, baseline, baseline]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("isolates one loop's prompt rendering failure and still advances the cursor", () =>
    Effect.gen(function* () {
      // A render failure comes from the Loop's authoring and would fail the same way on re-poll, so
      // it must not block the repository.
      const broken = yield* issueLoop("broken-prompt");
      const healthy = yield* issueLoop("healthy-prompt");
      const cursorWrites: Array<CursorKey> = [];
      const cursors = Layer.succeed(CursorStore)({
        remove: () => Effect.void,
        read: () => Effect.succeedNone,
        write: (key) =>
          Effect.sync(() => {
            cursorWrites.push(key);
          }),
      });
      const runs = Layer.succeed(RunEngine)({
        awaitingCi: Effect.succeed([]),
        settleCi: () => Effect.void,
        resolveFailure: () => Effect.void,
        pickOutcome: () => Effect.void,
        intervene: () => Effect.void,
        approve: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
        discardLeftovers: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        reconcile: Effect.die("unused"),
        admitCiFixes: Effect.die("unused"),
        drain: Effect.void,
        waitForUpgrade: () => Effect.void,
        cancelUpgrade: Effect.void,
        upgradeDrain: Effect.succeedNone,
        capacityWaits: Effect.succeed([]),
        retry: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
        revoke: () => Effect.succeed([]),
        submit: (submission) =>
          Effect.succeed(
            Claimed.make({
              eventId: submission.event.id,
              runId: RunId.make(`run-${submission.loop}`),
            }),
          ),
        transcript: () => Effect.die("unused"),
      });
      const parser = Layer.succeed(ConfigParser)({
        configWarnings: () => Effect.die("unused"),
        checkLoopDraft: () => Effect.die("unused"),
        parseAgentFile: () => Effect.die("unused"),
        parseLoopFile: () => Effect.die("unused"),
        parseUsineYaml: () => Effect.die("unused"),
        invalidEffects: () => Option.none(),
        allowsLabelChanges: () => true,
        unknownStream: () => Option.none(),
        unloadedStream: () => Option.none(),
        renderPrompt: (loop) =>
          loop.name === broken.name
            ? Effect.fail(
                ConfigFileError.make({
                  file: InstancePath.make(`loops/${loop.name}.md`),
                  stage: "expression",
                  expression: Option.some(Source.make("item.missing")),
                  message: "No such key: missing",
                }),
              )
            : Effect.succeed(`Rendered ${loop.name}.`),
      });
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        changes: (_repository, cursor) =>
          Effect.succeed(
            RepositoryChanges.make({
              cursor,
              items: [
                ChangedIssue.make({
                  number: 28,
                  updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
                }),
              ],
              backlog: false,
              nextPollAt: Option.none(),
            }),
          ),
        labels: () => Effect.succeed(emptyLabelCatalog),
        snapshot: () =>
          Effect.succeed(
            IssueSnapshot.make({
              payload: issuePayload(["ready"]),
              contentHash: ContentHash.make("c".repeat(64)),
            }),
          ),
      };
      const layer = testPollingLayer().pipe(
        Layer.provide(gitHubHostOverStore),
        Layer.provideMerge(intakeLayer),
        Layer.provide(idleCiMonitor),
        Layer.provide(
          Layer.mergeAll(
            appIdentityKind,
            noCycleBudgets,
            cursors,
            itemProjectionWriterLayer,
            itemProjectionReaderLayer,
            repositoryLabelProjectionReaderLayer,
            repositoryLabelProjectionWriterLayer,
            inertGitHubLabelWriterLayer,
            inertGitHubLabelWriterLayer,
            runs,
            celWithStreams,
            parser,
            Layer.succeed(GitHubPolling, github),
            loopControlLayer(),
          ),
        ),
      );

      return yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const decodedValue1 = yield* instanceWith([broken, healthy]);
        const cycle = yield* polling.poll(decodedValue1);
        // The intake reports the loop's failure as a failure of the GitHub source.
        assert.deepStrictEqual(cycle.failures, []);
        const failures = yield* SourceFailures.use(({ current }) => current);
        assert.strictEqual(failures.length, 1);
        assert.strictEqual(failures[0]?.plugin, "github");
        assert.deepStrictEqual(failures[0]?.failure.repository, Option.some(watchedRepository));
        assert.deepStrictEqual(failures[0]?.failure.data["errorTag"], "ConfigFileError");
        assert.strictEqual(cycle.submissions.length, 1);
        assert.strictEqual(cycle.submissions[0]?._tag, "Claimed");
        assert.strictEqual(cursorWrites.length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("runs one project loop on items from both repositories through one engine", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-polling-multi-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const multiConfig = yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        projects: [
          {
            id: "workspace",
            name: "Workspace",
            repositories: ["basaltbytes/one", "basaltbytes/two"],
          },
        ],
        repos: [{ name: "basaltbytes/one" }, { name: "basaltbytes/two" }],
        settings: { ci_poll_interval: 60 },
      });
      const loop = LoopFile.make({
        name: LoopName.make("workspace/watch-open"),
        trigger: Trigger.make({ on: issueStream.name, if: Source.make('item.state == "OPEN"') }),
        selector: Option.none(),
        approval: "required",
        step: StepName.make("run"),
        agent: agent.name,
        body: PromptTemplate.make("Implement issue {{ item.number }}."),
      });
      const instance = LoadedInstance.make({
        config: multiConfig,
        agents: [agent],
        invalidAgents: [],
        loops: [loop],
        quarantinedLoops: [],
        warnings: [],
      });
      const changedItems = [11, 12].map((number) =>
        ChangedIssue.make({ number, updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z") }),
      );
      const hashFor = (repository: string, number: number) =>
        ContentHash.make(
          `${(repository.endsWith("one") ? "a" : "b").repeat(32)}${String(number).repeat(16)}`,
        );
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        changes: (_repository, cursor) =>
          Effect.succeed(
            RepositoryChanges.make({
              cursor,
              items: changedItems,
              backlog: false,
              nextPollAt: Option.none(),
            }),
          ),
        labels: () => Effect.succeed(emptyLabelCatalog),
        snapshot: (repository, item) =>
          Effect.succeed(
            IssueSnapshot.make({
              payload: issuePayload([], item.number),
              contentHash: hashFor(repository, item.number),
            }),
          ),
      };

      // Four concurrent submissions across two repositories go to one SQLite engine: distinct Runs,
      // no lost or interleaved writes.
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const engine = yield* RunEngine;
        const cycle = yield* polling.poll(instance);
        assert.strictEqual(cycle.repositories, 2);
        assert.strictEqual(cycle.changedItems, 4);
        assert.strictEqual(cycle.failures.length, 0);
        assert.strictEqual(cycle.submissions.length, 4);
        const runIds = cycle.submissions.flatMap((submission) =>
          submission._tag === "Claimed" ? [submission.runId] : [],
        );
        assert.strictEqual(new Set(runIds).size, 4);
        for (const runId of runIds) {
          yield* waitForState(engine, runId, "Waiting");
        }
      }).pipe(Effect.provide(runtimeLayer(directory, github)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.live(
    "opens the next Run with a reloaded Agent and Loop while the open Run keeps its own",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-reload-agent-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const agentFile = (model: string) =>
          `---\nharness: codex\nmodel: ${model}\neffort: high\n---\nImplement the issue.\n`;
        const loopFile = (permissions: string) =>
          `---\ntrigger:\n  on: github.issue\n  if: item.labels.nodes.exists(label, label.name == "ready")\napproval: required\nstep: implement\nagent: developer\n${permissions}---\nImplement issue {{ item.number }}.\n`;
        yield* writeInstanceFiles(directory, [
          ["usine.yaml", `version: 1\nrepos:\n  - name: ${watchedRepository}\n`],
          ["agents/developer.md", agentFile("gpt-5.6-sol")],
          ["loops/start-dev.md", loopFile("permissions: read\n")],
        ]);
        const open = new Set([28]);
        const updatedAt = DateTime.makeUnsafe("2026-08-30T20:00:00Z");
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
          labels: () => Effect.succeed(emptyLabelCatalog),
          changes: (_repository, cursor) =>
            Effect.succeed(
              RepositoryChanges.make({
                cursor,
                items: [...open].map((number) => ChangedIssue.make({ number, updatedAt })),
                backlog: false,
                nextPollAt: Option.none(),
              }),
            ),
          snapshot: (_repository, item) =>
            Effect.succeed(
              IssueSnapshot.make({
                payload: issuePayload(["ready"], item.number),
                contentHash: ContentHash.make((item.number === 28 ? "a" : "b").repeat(64)),
              }),
            ),
        };
        const models: Array<string> = [];
        const permissions: Array<string> = [];
        const executor = Layer.succeed(StepExecutor)({
          workers: Effect.succeed([WorkerName.make("local")]),
          isLive: () => Effect.succeed(false),
          outcome: () => Effect.succeedNone,
          recover: () => Effect.succeed("found" as const),
          intervene: () => Effect.void,
          interrupt: () => Effect.void,
          occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
          sweep: Effect.void,
          discard: () => Effect.void,
          reserve: () =>
            Effect.succeed({
              worker: WorkerName.make("local"),
              kind: "local",
              release: Effect.void,
            }),
          execute: (execution) =>
            Effect.sync(() => {
              models.push(execution.agent.brain.model);
              permissions.push(execution.permissions);
              return StepCompletion.fromResult(
                StepResult.make({ message: "Implemented", facts: [] }),
              );
            }),
        });

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const engine = yield* RunEngine;
          const instances = yield* CurrentInstance;
          const currentInstance = yield* instances.get;
          const pollResult = yield* polling.poll(currentInstance);
          const openRun = claimedRun(pollResult);
          yield* waitForState(engine, openRun, "Waiting");

          yield* writeInstanceFiles(directory, [
            ["agents/developer.md", agentFile("gpt-5.7-sol")],
            ["loops/start-dev.md", loopFile("")],
          ]);
          const reload = yield* instances.reload;
          assert.deepStrictEqual(reload.agents.changed, [agent.name]);

          open.add(29);
          const nextInstance = yield* instances.get;
          const second = yield* polling.poll(nextInstance);
          const nextRun = second.submissions.flatMap((submission) =>
            submission._tag === "Claimed" && submission.runId !== openRun ? [submission.runId] : [],
          )[0];
          assert(nextRun !== undefined, "issue 29 opens a Run");

          assert.strictEqual((yield* engine.inspect(nextRun)).agent.brain.model, "gpt-5.7-sol");

          assert.strictEqual((yield* engine.inspect(openRun)).agent.brain.model, "gpt-5.6-sol");

          assert.strictEqual((yield* engine.inspect(nextRun)).permissions, "write");

          assert.strictEqual((yield* engine.inspect(openRun)).permissions, "read");

          const decodedValue14 = jsonKey(["operator-approval", openRun]);
          const dedupKey = DedupKey.make(decodedValue14);
          yield* engine.approve(
            openRun,
            Event.make({
              id: EventId.make(dedupKey),
              dedupKey,
              payload: {},
              receivedAt: updatedAt,
            }),
            ApprovalSource.make({ channel: "ui", approver: Option.none() }),
          );
          yield* waitForState(engine, openRun, "Succeeded");
          assert.deepStrictEqual(models, ["gpt-5.6-sol"]);
          assert.deepStrictEqual(permissions, ["read"]);
        }).pipe(
          Effect.provide(
            Layer.merge(
              runtimeLayer(directory, github, executor),
              reloadableInstanceLayer(directory),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

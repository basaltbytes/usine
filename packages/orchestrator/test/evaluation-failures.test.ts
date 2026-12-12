import { gitHubHostOverStore } from "./support/polling.ts";
import { jsonKey } from "@usine/core/json-key";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { idleCiMonitor } from "./support/ci.ts";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { CursorStore } from "@usine/engine/cursor";
import { Claimed, RunEngine } from "@usine/engine/engine";
import { Source } from "@usine/expression/expression-engine";
import {
  ChangedIssue,
  ChangedPullRequest,
  ContentHash,
  EntityTag,
  GitHubItemNotFoundError,
  GitHubPolling,
  type IssuePayload,
  IssueSnapshot,
  PollCursor,
  PullRequestPayload,
  PullRequestSnapshot,
  RepositoryChanges,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import { GitHubApiError } from "@usine/github/github-app";
import {
  Clock,
  DateTime,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Schema,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import { sourceFailureNeeds } from "../src/operator/source-failures.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { gitHubItemKey } from "@usine/github/item";
import {
  inertGitHubLabelWriterLayer,
  itemProjectionWriterLayer,
  itemProjectionReaderLayer,
  loopControlLayer,
  memoryCursorStore,
  noCycleBudgets,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
  baseBranches,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const updatedAt = DateTime.makeUnsafe("2026-10-17T10:00:00Z");
const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [{ name: repository }],
  settings: { ci_poll_interval: 60 },
});
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
  persona: AgentPersona.make("Implement the issue."),
});

const loop = (name: string, condition: string, body: string, on: "issue" | "pr" = "issue") =>
  LoopFile.make({
    name: LoopName.make(name),
    trigger: Trigger.make({
      on: on === "issue" ? issueStream.name : pullRequestStream.name,
      if: Source.make(condition),
    }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: agent.name,
    body: PromptTemplate.make(body),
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

const issuePayload = (number: number, milestone: string | null): IssuePayload => ({
  number,
  title: "Nullable fields",
  body: "",
  url: `https://github.com/basaltbytes/usine/issues/${number}`,
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-10-17T09:00:00Z",
  updatedAt: "2026-10-17T10:00:00Z",
  closedAt: null,
  author: null,
  issueType: null,
  milestone: milestone === null ? null : { title: milestone },
  labelEvents: {},
  labels: { totalCount: 1, nodes: [{ name: "ready" }] },
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

const pullRequestPayload = (number: number) =>
  Schema.decodeEffect(PullRequestPayload)({
    ...issuePayload(number, null),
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
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: null,
    reviewThreads: { totalCount: 0, nodes: [] },
    reviewRequests: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0, nodes: [] },
    closingIssuesReferences: { totalCount: 0, nodes: [] },
  });

const advanced = PollCursor.make({
  entityTag: Option.some(EntityTag.make('W/"advanced"')),
  watermark: Option.some(updatedAt),
});

/** Returns `items` once from an empty cursor, then no changes. */
const changesOnce =
  (items: ReadonlyArray<ChangedIssue | ChangedPullRequest>): GitHubPolling["Service"]["changes"] =>
  (_repository, cursor) =>
    Effect.succeed(
      Option.isNone(cursor.entityTag)
        ? RepositoryChanges.make({
            cursor: advanced,
            items,
            backlog: false,
            nextPollAt: Option.none(),
          })
        : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() }),
    );

const submissions: Array<string> = [];

const claimingRuns = Layer.succeed(RunEngine)({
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
    Effect.sync(() => {
      submissions.push(submission.loop);
      return Claimed.make({
        eventId: submission.event.id,
        runId: RunId.make(`run-${submissions.length}`),
      });
    }),
  transcript: () => Effect.die("unused"),
});

/** A new TestPolling, as one `usine up` process builds it, over a shared cursor store. */
const processLayer = (github: GitHubPolling["Service"], cursors: CursorStore["Service"]) =>
  testPollingLayer().pipe(
    Layer.provide(gitHubHostOverStore),
    Layer.provideMerge(intakeLayer),
    Layer.provide(idleCiMonitor),
    Layer.provide(
      Layer.mergeAll(
        appIdentityKind,
        noCycleBudgets,
        Layer.succeed(CursorStore)(cursors),
        itemProjectionWriterLayer,
        itemProjectionReaderLayer,
        repositoryLabelProjectionReaderLayer,
        repositoryLabelProjectionWriterLayer,
        inertGitHubLabelWriterLayer,
        inertGitHubLabelWriterLayer,
        claimingRuns,
        celWithStreams,
        ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
        Layer.succeed(GitHubPolling, github),
        loopControlLayer(),
      ),
    ),
  );

const capturedLogs = () => {
  const lines: Array<{ readonly level: string; readonly text: string }> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    lines.push({
      level: logLevel,
      text: jsonKey(message),
    });
  });
  return {
    logger,
    errors: (pattern: RegExp) =>
      lines.filter(({ level, text }) => level === "Error" && pattern.test(text)).length,
  };
};

const FAILED = /Loop evaluation failed on an Item/u;

/** The Needs you entries of the sources' failures. */
const failureNeeds = SourceFailures.use(({ current }) => current).pipe(
  Effect.map(sourceFailureNeeds),
);

const storedUnfetchedItems = (cursors: ReturnType<typeof memoryCursorStore>) =>
  Effect.gen(function* () {
    return (yield* Schema.decodeUnknownEffect(
      Schema.Struct({ unfetchedItems: Schema.Array(Schema.Struct({ number: Schema.Finite })) }),
    )(cursors.stored.get(`plugin:github:poll:${repository}`))).unfetchedItems.map(
      ({ number }) => number,
    );
  });

const storedFailingItems = (cursors: ReturnType<typeof memoryCursorStore>) =>
  Effect.gen(function* () {
    return (yield* Schema.decodeUnknownEffect(
      Schema.Struct({ failingItems: Schema.Array(Schema.Struct({ number: Schema.Finite })) }),
    )(cursors.stored.get(`plugin:github:poll:${repository}`))).failingItems.map(
      ({ number }) => number,
    );
  });

describe("Loop evaluation failures", () => {
  it.effect(
    "isolates a failing if: to its Loop and Item, advances the cursor, and reports it once",
    () =>
      Effect.gen(function* () {
        submissions.length = 0;
        const cursors = memoryCursorStore();
        const fetched: Array<number> = [];
        const logs = capturedLogs();
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
          missingIssues: () => Effect.succeed([]),
          labels: () =>
            Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
          changes: changesOnce([
            ChangedIssue.make({ number: 28, updatedAt }),
            ChangedIssue.make({ number: 29, updatedAt }),
          ]),
          snapshot: (_repository, item) =>
            Effect.sync(() => {
              fetched.push(item.number);
              return IssueSnapshot.make({
                payload: issuePayload(item.number, item.number === 28 ? null : "v1"),
                contentHash: ContentHash.make(String(item.number).repeat(32)),
              });
            }),
        };
        const instance = yield* instanceWith([
          loop("milestone", 'item.milestone.title == "v1"', "Plan {{ item.number }}."),
          loop("ready", 'item.labels.nodes.exists(label, label.name == "ready")', "Do it."),
        ]);

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const first = yield* polling.poll(instance);
          assert.deepStrictEqual(submissions.sort(), ["milestone", "ready", "ready"]);
          // The intake reports the failure, so the poll cycle doesn't.
          assert.deepStrictEqual(first.failures, []);
          const needs = yield* failureNeeds;
          assert.strictEqual(needs.length, 1);
          assert.strictEqual(
            needs[0]?.id,
            `source-failure:github:evaluation:milestone:${gitHubItemKey(repository, 28)}`,
          );
          assert.strictEqual(needs[0]?.failure.data["errorTag"], "ExpressionEvaluationError");
          assert.match(
            needs[0]?.failure.message ?? "",
            /^Loop "milestone": if: failed on issue \\#28: No such key: title/u,
          );
          const saved = yield* Schema.decodeUnknownEffect(Schema.Struct({ cursor: PollCursor }))(
            cursors.stored.get(`plugin:github:poll:${repository}`),
          );
          assert.deepStrictEqual(saved.cursor, advanced);
          const decodedValue12 = yield* storedFailingItems(cursors);
          assert.deepStrictEqual(decodedValue12, [28]);

          yield* polling.poll(instance);
          const repeated = yield* failureNeeds;
          assert.deepStrictEqual(repeated, needs);
          assert.deepStrictEqual(fetched.sort(), [28, 29]);
          assert.strictEqual(logs.errors(FAILED), 1);
        }).pipe(
          Effect.provide(
            processLayer(github, cursors.store).pipe(
              Layer.provideMerge(Logger.layer([logs.logger])),
            ),
          ),
        );
      }),
  );

  it.effect("logs a prompt failure on an open pull request once per content hash", () =>
    Effect.gen(function* () {
      submissions.length = 0;
      const cursors = memoryCursorStore();
      const logs = capturedLogs();
      let contentHash = "a";
      let fetches = 0;
      const base = baseBranches();
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: base.baseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: changesOnce([ChangedPullRequest.make({ number: 12, updatedAt })]),
        snapshot: () =>
          Effect.gen(function* () {
            fetches += 1;
            return PullRequestSnapshot.make({
              payload: yield* pullRequestPayload(12),
              contentHash: ContentHash.make(contentHash.repeat(64)),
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
      const instance = yield* instanceWith([
        loop("review", 'item.state == "OPEN"', "Review {{ item.statusCheckRollup.state }}.", "pr"),
      ]);

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        yield* polling.poll(instance);
        const needs = yield* failureNeeds;
        assert.strictEqual(needs.length, 1);
        assert.match(
          needs[0]?.failure.message ?? "",
          /^Loop "review": prompt \{\{ item\.statusCheckRollup\.state \}\} failed on pull request \\#12: No such key: state/u,
        );
        // The poll that first records the base branch head fetches the pull request again; the
        // failure stays reported without being logged again.
        yield* polling.poll(instance);
        const repeated = yield* failureNeeds;
        assert.deepStrictEqual(repeated, needs);
        assert.strictEqual(fetches, 2);
        assert.strictEqual(logs.errors(FAILED), 1);

        contentHash = "b";
        base.move();
        yield* polling.poll(instance);
        assert.strictEqual(logs.errors(FAILED), 2);
        assert.deepStrictEqual(submissions, []);
      }).pipe(
        Effect.provide(
          processLayer(github, cursors.store).pipe(Layer.provideMerge(Logger.layer([logs.logger]))),
        ),
      );
    }),
  );

  it.effect("retries a failing issue on the first poll of the next process", () =>
    Effect.gen(function* () {
      submissions.length = 0;
      const cursors = memoryCursorStore();
      const fetched: Array<number> = [];
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: changesOnce([ChangedIssue.make({ number: 28, updatedAt })]),
        snapshot: (_repository, item) =>
          Effect.sync(() => {
            fetched.push(item.number);
            return IssueSnapshot.make({
              payload: issuePayload(item.number, null),
              contentHash: ContentHash.make("c".repeat(64)),
            });
          }),
      };
      const condition = 'item.labels.nodes.exists(label, label.name == "ready")';

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const broken = yield* instanceWith([
          loop("plan", condition, "Plan {{ item.milestone.title }}."),
        ]);
        yield* polling.poll(broken);
        const reported = yield* failureNeeds;
        assert.strictEqual(reported.length, 1);
        const decodedValue11 = yield* storedFailingItems(cursors);
        assert.deepStrictEqual(decodedValue11, [28]);
        // Within one process the Loop cannot change, so an unchanged Item is not fetched again.
        yield* polling.poll(broken);
        assert.deepStrictEqual(fetched, [28]);
      }).pipe(Effect.provide(processLayer(github, cursors.store)));

      // The operator fixes the prompt and restarts; detection reports no change.
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const fixed = yield* instanceWith([
          loop(
            "plan",
            condition,
            'Plan {{ item.milestone != null ? item.milestone.title : "no milestone" }}.',
          ),
        ]);
        const retried = yield* polling.poll(fixed);
        assert.deepStrictEqual(fetched, [28, 28]);
        assert.deepStrictEqual(retried.failures, []);
        const recovered = yield* failureNeeds;
        assert.deepStrictEqual(recovered, []);
        assert.deepStrictEqual(submissions, ["plan"]);
        const decodedValue10 = yield* storedFailingItems(cursors);
        assert.deepStrictEqual(decodedValue10, []);
      }).pipe(Effect.provide(processLayer(github, cursors.store)));
    }),
  );

  it.effect(
    "polls again and retries a failing issue after a reload that a hint waiting for a backoff read",
    () =>
      Effect.gen(function* () {
        submissions.length = 0;
        const cursors = memoryCursorStore();
        const added = RepositoryName.make("basaltbytes/added");
        const polled: Array<readonly [string, number]> = [];
        const fetched: Array<number> = [];
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
          missingIssues: () => Effect.succeed([]),
          labels: () =>
            Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
          changes: (on, cursor) =>
            Effect.gen(function* () {
              polled.push([on, yield* Clock.currentTimeMillis]);
              return on === repository && Option.isNone(cursor.entityTag)
                ? RepositoryChanges.make({
                    cursor: advanced,
                    items: [ChangedIssue.make({ number: 28, updatedAt })],
                    backlog: false,
                    nextPollAt: Option.none(),
                  })
                : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
            }),
          snapshot: (_repository, item) =>
            Effect.sync(() => {
              fetched.push(item.number);
              return IssueSnapshot.make({
                payload: issuePayload(item.number, null),
                contentHash: ContentHash.make("c".repeat(64)),
              });
            }),
        };
        const condition = 'item.labels.nodes.exists(label, label.name == "ready")';
        const broken = yield* instanceWith([
          loop("plan", condition, "Plan {{ item.milestone.title }}."),
        ]);
        // The operator fixes the prompt and registers a second repository.
        const fixed = LoadedInstance.make({
          ...(yield* instanceWith([
            loop(
              "plan",
              condition,
              'Plan {{ item.milestone != null ? item.milestone.title : "no milestone" }}.',
            ),
          ])),
          config: yield* Schema.decodeEffect(UsineConfig)({
            version: 1,
            repos: [{ name: repository }, { name: added }],
            settings: { ci_poll_interval: 60 },
          }),
        });

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const current = yield* SubscriptionRef.make(broken);
          const fiber = yield* Effect.forkChild(
            polling.run({
              get: SubscriptionRef.get(current),
              changes: SubscriptionRef.changes(current),
            }),
          );
          yield* TestClock.adjust("1 millis");
          assert.deepStrictEqual(fetched, [28]);
          const failing = yield* storedFailingItems(cursors);
          assert.deepStrictEqual(failing, [28]);
          yield* TestClock.adjust("10 seconds");
          // The hint waits for the backoff, then reads the subscriptions of the reloaded instance.
          yield* polling.hint(repository, undefined, Option.some(DateTime.makeUnsafe(30_000)));
          yield* TestClock.adjust("5 seconds");
          yield* SubscriptionRef.set(current, fixed);
          yield* TestClock.adjust("15 seconds");
          assert.deepStrictEqual(polled, [
            [repository, 0],
            [repository, 30_000],
            [repository, 30_000],
            [added, 30_000],
          ]);
          assert.deepStrictEqual(fetched, [28, 28]);
          assert.deepStrictEqual(submissions, ["plan"]);
          const retried = yield* storedFailingItems(cursors);
          assert.deepStrictEqual(retried, []);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(processLayer(github, cursors.store)));
      }),
  );

  it.effect(
    "retries a failing issue after a reload while the poll waits for the GitHub backoff",
    () =>
      Effect.gen(function* () {
        submissions.length = 0;
        const cursors = memoryCursorStore();
        const fetched: Array<number> = [];
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
          missingIssues: () => Effect.succeed([]),
          labels: () =>
            Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
          changes: changesOnce([ChangedIssue.make({ number: 28, updatedAt })]),
          snapshot: (_repository, item) =>
            Effect.sync(() => {
              fetched.push(item.number);
              return IssueSnapshot.make({
                payload: issuePayload(item.number, null),
                contentHash: ContentHash.make("c".repeat(64)),
              });
            }),
        };
        const condition = 'item.labels.nodes.exists(label, label.name == "ready")';
        const broken = yield* instanceWith([
          loop("plan", condition, "Plan {{ item.milestone.title }}."),
        ]);
        const fixed = yield* instanceWith([
          loop(
            "plan",
            condition,
            'Plan {{ item.milestone != null ? item.milestone.title : "no milestone" }}.',
          ),
        ]);

        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const current = yield* SubscriptionRef.make(broken);
          const fiber = yield* Effect.forkChild(
            polling.run({
              get: SubscriptionRef.get(current),
              changes: SubscriptionRef.changes(current),
            }),
          );
          yield* TestClock.adjust("1 millis");
          assert.deepStrictEqual(fetched, [28]);
          // A core request meets a rate limit, so the poll due at 60 s waits until 90 s.
          yield* TestClock.adjust("50 seconds");
          yield* polling.defer(Option.some(DateTime.makeUnsafe(90_000)));
          yield* TestClock.adjust("20 seconds");
          assert.deepStrictEqual(fetched, [28]);
          yield* SubscriptionRef.set(current, fixed);
          yield* TestClock.adjust("20 seconds");
          assert.deepStrictEqual(fetched, [28, 28]);
          assert.deepStrictEqual(submissions, ["plan"]);
          const retried = yield* storedFailingItems(cursors);
          assert.deepStrictEqual(retried, []);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(processLayer(github, cursors.store)));
      }),
  );

  it.effect("drops a failing Item it can no longer fetch instead of stalling the repository", () =>
    Effect.gen(function* () {
      submissions.length = 0;
      const cursors = memoryCursorStore();
      let deleted = false;
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: changesOnce([ChangedIssue.make({ number: 28, updatedAt })]),
        snapshot: (_repository, item) =>
          deleted
            ? Effect.fail(
                GitHubItemNotFoundError.make({
                  operation: "fetch-issue-snapshot",
                  item: item.number,
                  message: `GitHub has no issue ${item.number}`,
                }),
              )
            : Effect.succeed(
                IssueSnapshot.make({
                  payload: issuePayload(item.number, null),
                  contentHash: ContentHash.make("d".repeat(64)),
                }),
              ),
      };
      const instance = yield* instanceWith([
        loop("plan", 'item.state == "OPEN"', "Plan {{ item.milestone.title }}."),
      ]);

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        yield* polling.poll(instance);
        const decodedValue8 = yield* storedFailingItems(cursors);
        assert.deepStrictEqual(decodedValue8, [28]);
      }).pipe(Effect.provide(processLayer(github, cursors.store)));

      deleted = true;
      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const cycle = yield* polling.poll(instance);
        assert.deepStrictEqual(cycle.failures, []);
        const decodedValue7 = yield* storedFailingItems(cursors);
        assert.deepStrictEqual(decodedValue7, []);
      }).pipe(Effect.provide(processLayer(github, cursors.store)));
    }),
  );

  it.effect("reports sustained snapshot failures while retrying only the deferred Items", () =>
    Effect.gen(function* () {
      submissions.length = 0;
      const cursors = memoryCursorStore();
      const fetched: Array<number> = [];
      const unavailable = new Set([3, 5, 7]);
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: changesOnce(
          Array.from({ length: 10 }, (_, index) =>
            ChangedIssue.make({ number: index + 1, updatedAt }),
          ),
        ),
        snapshot: (_repository, item) =>
          Effect.gen(function* () {
            fetched.push(item.number);
            if (unavailable.has(item.number))
              return yield* GitHubApiError.make({
                operation: "fetch-issue-snapshot",
                status: Option.some(504),
                message: "GitHub returned HTTP status 504",
              });
            return IssueSnapshot.make({
              payload: issuePayload(item.number, null),
              contentHash: ContentHash.make("e".repeat(64)),
            });
          }),
      };
      const instance = yield* instanceWith([
        loop("plan", 'item.state == "OPEN"', "Plan {{ item.number }}."),
      ]);

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        const first = yield* polling.poll(instance);
        assert.deepStrictEqual(first.failures, []);
        assert.strictEqual(first.submissions.length, 7);
        const saved = yield* Schema.decodeUnknownEffect(Schema.Struct({ cursor: PollCursor }))(
          cursors.stored.get(`plugin:github:poll:${repository}`),
        );
        assert.deepStrictEqual(saved.cursor, advanced);
        const decodedValue3 = yield* storedUnfetchedItems(cursors);
        assert.deepStrictEqual(decodedValue3, [3, 5, 7]);

        const second = yield* polling.poll(instance);
        assert.deepStrictEqual(second.failures, []);
        const third = yield* polling.poll(instance);
        assert.strictEqual(third.failures.length, 3);
        assert(third.failures.every(({ errorTag }) => errorTag === "GitHubApiError"));
        assert(third.failures.every(({ message }) => message.includes("fetch-issue-snapshot")));
        const decodedValue2 = yield* storedUnfetchedItems(cursors);
        assert.deepStrictEqual(decodedValue2, [3, 5, 7]);
        assert.strictEqual(third.submissions.length, 0);

        unavailable.clear();
        fetched.length = 0;
        const recovered = yield* polling.poll(instance);
        assert.deepStrictEqual(recovered.failures, []);
        assert.deepStrictEqual(
          [...fetched].sort((left, right) => left - right),
          [3, 5, 7],
        );
        assert.strictEqual(recovered.submissions.length, 3);
        const decodedValue1 = yield* storedUnfetchedItems(cursors);
        assert.deepStrictEqual(decodedValue1, []);

        fetched.length = 0;
        yield* polling.poll(instance);
        assert.deepStrictEqual(fetched, []);
        assert.strictEqual(submissions.length, 10);
      }).pipe(Effect.provide(processLayer(github, cursors.store)));
    }),
  );

  it.effect("fails the cycle and keeps the cursor when a snapshot fails with a client error", () =>
    Effect.gen(function* () {
      submissions.length = 0;
      const cursors = memoryCursorStore();
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: changesOnce([
          ChangedIssue.make({ number: 28, updatedAt }),
          ChangedIssue.make({ number: 29, updatedAt }),
        ]),
        snapshot: (_repository, item) =>
          item.number === 29
            ? Effect.fail(
                GitHubApiError.make({
                  operation: "fetch-issue-snapshot",
                  status: Option.some(401),
                  message: "GitHub returned HTTP status 401",
                }),
              )
            : Effect.succeed(
                IssueSnapshot.make({
                  payload: issuePayload(item.number, null),
                  contentHash: ContentHash.make("f".repeat(64)),
                }),
              ),
      };
      const instance = yield* instanceWith([
        loop("plan", 'item.state == "OPEN"', "Plan {{ item.number }}."),
      ]);

      yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const cycle = yield* polling.poll(instance);
          assert.deepStrictEqual(
            cycle.failures.map(({ errorTag }) => errorTag),
            attempt === 3 ? ["GitHubApiError"] : [],
          );
          assert.strictEqual(cursors.stored.size, 0);
        }
      }).pipe(Effect.provide(processLayer(github, cursors.store)));
    }),
  );
});

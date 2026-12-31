import { RequestPermissions, RoleBinding, ProjectScope, GitHubUserId } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import {
  type AgentSessionEvent,
  SessionFinished,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Attempt, AttemptId, AttemptNumber } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import { AttemptCanceled, AttemptFailed } from "@usine/core/attempt/outcome";
import { LoopName } from "@usine/core/loop";
import { plainText } from "@usine/core/message";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { WorkerName } from "@usine/core/worker";
import { EnginePersistenceError, UnconfirmedStop } from "@usine/engine/engine";
import { LoopSighting, RunSummary } from "@usine/engine/run-reader";
import type { TranscriptEntry } from "@usine/engine/transcript";
import { DateTime, Effect, Fiber, Layer, Logger, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { OperatorObservation } from "../src/operator/operator.ts";
import { UnconfirmedStopView } from "@usine/api/run";
import { gitHubPluginName } from "@usine/github/items";
import type { DeskView } from "@usine/api/desk";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { gitHubItemKey } from "@usine/github/item";
import {
  time,
  repository,
  review,
  instance,
  itemKey,
  attempt,
  summary,
  sighting,
  canceledByOperator,
  ask,
  sessionReports,
  tokenReports,
  deskLayer,
  parent,
  child,
  outbound,
} from "./support/desk.ts";

describe("Operator desk", () => {
  it.effect(
    "names the other loop and run holding a queued event instead of awaiting a poll",
    () => {
      const blocker = summary("review-7", 7, RunState.Pending.make(), "09:00:00", [], review);
      const behind = { runId: blocker.run.id, loop: review.name };
      return Effect.gen(function* () {
        const desk = yield* (yield* OperatorObservation).desk;
        const stalled = desk.notMoving.filter(({ item }) => item.number === 7);
        assert.lengthOf(stalled, 1);
        const reason = stalled[0]?.reason;
        assert(reason?._tag === "BehindRun");
        assert.strictEqual(reason.loop, behind.loop);
        assert.strictEqual(reason.runId, behind.runId);
      }).pipe(
        Effect.provide(
          deskLayer({
            runs: [blocker],
            unconfirmed: [],
            queued: LoopSighting.make({ ...sighting(7, null), behind: Option.some(behind) }),
          }),
        ),
      );
    },
  );

  it.effect("shows the last error of the running Run that reconnects, and of no other", () =>
    Effect.gen(function* () {
      const { running } = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        running.map(({ run }) => [
          run.id,
          run.reconnecting === null ? null : plainText(run.reconnecting.message),
        ]),
        [
          [
            RunId.make("running-8"),
            "Reconnecting to the attempt on local after a server restart. Last error: lost contact",
          ],
          [RunId.make("running-20"), null],
        ],
      );
    }).pipe(Effect.provide(deskLayer())),
  );

  // Catches a call shown after its result, one of a session that waits for another, and a written
  // file sent whole to every client.
  it.effect("shows the open tool call of the session that worked last, with its strings cut", () =>
    Effect.gen(function* () {
      const event = (sequence: number, sessionEvent: AgentSessionEvent) =>
        outbound(
          sequence,
          time("11:50:00"),
          AttemptChannel.SessionEvent.make({ event: sessionEvent }),
        );
      const delegating = event(
        1,
        ToolStarted.make({ session: parent, callId: "1", tool: "Agent", input: {} }),
      );
      const finished = (sequence: number, callId: string) =>
        event(
          sequence,
          ToolFinished.make({ session: child, callId, tool: "Read", output: "", isError: false }),
        );
      const reading = event(
        2,
        ToolStarted.make({ session: child, callId: "2", tool: "Read", input: { path: "a.ts" } }),
      );
      const writing = event(
        3,
        ToolStarted.make({
          session: child,
          callId: "3",
          tool: "Write",
          input: { path: "b.ts", edits: [{ text: "x".repeat(5_000) }], line: 3 },
        }),
      );
      const cut = { path: "b.ts", edits: [{ text: "x".repeat(200) }], line: 3 };
      const cases: ReadonlyArray<
        readonly [ReadonlyArray<TranscriptEntry>, Array<Schema.Json> | null]
      > = [
        [[], null],
        [[delegating], ["Agent", {}]],
        [
          [delegating, reading, writing],
          ["Write", cut],
        ],
        [
          [delegating, reading, writing, finished(4, "3")],
          ["Read", { path: "a.ts" }],
        ],
        [[delegating, reading, finished(4, "2")], null],
        [[delegating, reading, event(4, SessionFinished.make({ session: child }))], null],
      ];
      for (const [transcript, expected] of cases) {
        const { running } = yield* OperatorObservation.use(({ desk }) => desk).pipe(
          Effect.provide(deskLayer({ runs: [], unconfirmed: [], transcript })),
        );
        const call = running.find(({ run }) => run.id === "running-8")?.currentCall ?? null;
        assert.deepStrictEqual(call === null ? null : [call.tool, call.input], expected);
      }
    }),
  );

  it.effect("says why each Item a Loop matches has no Attempt running on it", () =>
    Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.notMoving.map(({ loop, item, reason }) => [item.number, loop, reason._tag]),
        [
          [3, "start-dev", "AwaitingApproval"],
          [2, "start-dev", "SuppressedForOperator"],
          [13, "start-dev", "ConfigurationHeld"],
          [5, "start-dev", "CycleBudgetUsedUp"],
          [17, "start-dev", "RunFailed"],
          [6, "start-dev", "RunFailed"],
          [1, "start-dev", "ClosedUnchanged"],
          [19, "review", "LoopPaused"],
          [18, "review", "LoopPaused"],
          [10, "review", "LoopPaused"],
          [4, "start-dev", "QueuedForWorker"],
          [16, "start-dev", "AwaitingPoll"],
          [15, "start-dev", "AwaitingPoll"],
          [14, "start-dev", "AwaitingPoll"],
          [7, "start-dev", "AwaitingPoll"],
        ],
      );
      const runOf = (number: number) => {
        const reason = desk.notMoving.find(({ item }) => item.number === number)?.reason;
        return reason !== undefined && "run" in reason ? reason.run.id : null;
      };
      assert.strictEqual(runOf(1), RunId.make("canceled-1"));
      assert.strictEqual(runOf(2), RunId.make("blocked-2"));
      assert.strictEqual(runOf(3), RunId.make("waiting-3"));
      assert.strictEqual(runOf(13), RunId.make("misconfigured-13"));
      const retriedWithCurrentAgent = (number: number) => {
        const reason = desk.notMoving.find(({ item }) => item.number === number)?.reason;
        assert(reason?._tag === "RunFailed");
        return reason.agentChangedSinceConfigurationFailure;
      };
      assert.isTrue(retriedWithCurrentAgent(17), "the Agent changed after a configuration failure");
      assert.isFalse(retriedWithCurrentAgent(6), "the Run failed on the Agent's work");
      const queuedReason = desk.notMoving.find(({ item }) => item.number === 4)?.reason;
      assert(queuedReason?._tag === "QueuedForWorker");
      assert.strictEqual(queuedReason.ahead, 2, "two queued Runs take a slot first");
      assert.strictEqual(queuedReason.priority, -1);
      const budget = desk.notMoving.find(({ item }) => item.number === 5)?.reason;
      assert(budget?._tag === "CycleBudgetUsedUp");
      assert.strictEqual(budget.ask.id, ask.id);
    }).pipe(Effect.provide(deskLayer())),
  );

  it.effect("gives each stalled Item the action that unblocks it, or none", () =>
    Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.notMoving.map(({ item, action }): ReadonlyArray<Schema.Json> => {
          const number: number = item.number;
          return action?._tag === "Operation"
            ? [number, action.label, action.operation, action.parameters, action.can.allowed]
            : [number, action?._tag ?? null];
        }),
        [
          [3, "Approve", "usine.approve", { runId: "waiting-3" }, true],
          [
            2,
            "Mark resolved",
            "usine.resolve_failure",
            { runId: "blocked-2", attemptId: "blocked-2-attempt" },
            true,
          ],
          [13, "Retry", "usine.retry", { runId: "misconfigured-13" }, true],
          [5, "Reset cycle budget", "usine.reset_cycle_budget", { askId: ask.id }, true],
          [
            17,
            "Retry with current agent",
            "usine.retry_with_current_agent",
            { runId: "edited-17" },
            true,
          ],
          [6, "Retry", "usine.retry", { runId: "failed-6" }, true],
          [1, "Run again", "usine.run_again", { runId: "canceled-1" }, true],
          [19, "Resume", "usine.unpause", { loop: "review" }, true],
          [18, "Resume", "usine.unpause", { loop: "review" }, true],
          [10, "Resume", "usine.unpause", { loop: "review" }, true],
          // The factory, not a person, moves these Items on.
          [4, null],
          [16, null],
          [15, null],
          [14, null],
          [7, null],
        ],
      );
    }).pipe(Effect.provide(deskLayer())),
  );

  it.effect(
    "says that an Item's open Run waits for the stop of an earlier Attempt on the Item",
    () =>
      Effect.gen(function* () {
        const desk = yield* (yield* OperatorObservation).desk;
        const reason = desk.notMoving.find(({ item }) => item.number === 4)?.reason;
        assert(reason?._tag === "WaitingForStop");
        assert.strictEqual(reason.run.id, RunId.make("queued-4"));
        assert.deepStrictEqual(
          reason.stop,
          UnconfirmedStopView.make({
            runId: RunId.make("canceled-4"),
            attemptNumber: AttemptNumber.make(1),
            worker: WorkerName.make("local"),
          }),
        );
        assert.deepStrictEqual(
          desk.notMoving
            .filter(({ item }) => item.number === 4 || item.number === 7)
            .map(({ item, reason: { _tag } }) => [item.number, _tag]),
          [
            [4, "WaitingForStop"],
            [7, "AwaitingPoll"],
          ],
        );
      }).pipe(
        Effect.provide(
          deskLayer({
            runs: [
              summary("canceled-4", 4, canceledByOperator, "08:40:00", [
                attempt(
                  "canceled-4",
                  "08:41:00",
                  Option.some(AttemptCanceled.make()),
                  Option.some("08:45:00"),
                ),
              ]),
            ],
            unconfirmed: [
              UnconfirmedStop.make({
                attemptId: AttemptId.make("canceled-4-attempt"),
                runId: RunId.make("canceled-4"),
                loop: LoopName.make("another-loop"),
                itemKey: itemKey(4),
                worker: WorkerName.make("local"),
                reason: "cancel",
              }),
            ],
          }),
        ),
      ),
  );

  it.effect("keeps the ten newest authorized outcomes beyond a full page of hidden runs", () =>
    Effect.gen(function* () {
      const hidden = RepositoryName.make("acme/hidden");
      const second = RepositoryName.make("acme/second");
      const loaded = LoadedInstance.make({
        ...(yield* instance),
        loops: [],
        config: yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [{ name: repository }, { name: second }, { name: hidden }],
          projects: [
            { id: "visible", name: "Visible", repositories: [repository, second] },
            { id: "hidden", name: "Hidden", repositories: [hidden] },
          ],
        }),
      });
      const closed = Array.from({ length: 122 }, (_, index) => {
        const repo = index < 110 ? hidden : index % 2 === 0 ? repository : second;
        return RunSummary.make({
          ...summary(`recent-${index}`, index + 100, RunState.Succeeded.make(), "12:00:00"),
          repository: repo,
          itemKey: gitHubItemKey(repo, index + 100),
          closedAt: Option.some(DateTime.add(time("13:00:00"), { seconds: -index })),
        });
      });
      return yield* Effect.gen(function* () {
        const observation = yield* OperatorObservation;
        for (const role of ["viewer", "operator", "maintainer"] as const) {
          const grants = RoleBinding.make({
            name: role,
            member: GitHubUserId.make(1),
            role,
            scope: ProjectScope.make({ project: ProjectId.make("visible") }),
          }).permissions;
          const desk = yield* observation.desk.pipe(
            Effect.provideService(RequestPermissions, grants),
          );
          assert.deepStrictEqual(
            desk.lastOutcomes.map(({ run }) => run.id),
            closed.slice(110, 120).map(({ run }) => run.id),
          );
        }
        const empty = yield* observation.desk.pipe(Effect.provideService(RequestPermissions, []));
        assert.deepStrictEqual(empty.lastOutcomes, []);
        const admin = yield* observation.desk;
        assert.deepStrictEqual(
          admin.lastOutcomes.map(({ run }) => run.id),
          closed.slice(0, 10).map(({ run }) => run.id),
        );
      }).pipe(
        Effect.provide(deskLayer({ runs: closed, unconfirmed: [] }, fixedInstanceLayer(loaded))),
      );
    }),
  );

  // Catches a desk that reads the item of a Run that the caller can't see, or reads one twice.
  it.effect("reads the item of each running Run once, and only if the caller can see the Run", () =>
    Effect.gen(function* () {
      const hidden = RepositoryName.make("acme/hidden");
      const loaded = LoadedInstance.make({
        ...(yield* instance),
        loops: [],
        config: yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [{ name: repository }, { name: hidden }],
          projects: [
            { id: "visible", name: "Visible", repositories: [repository] },
            { id: "hidden", name: "Hidden", repositories: [hidden] },
          ],
        }),
      });
      // The desk's Items have neither of these numbers, so only a read of one Item can name them.
      const running = (id: string, repo: RepositoryName, number: number) =>
        RunSummary.make({
          ...summary(id, number, RunState.Running.make(), "11:00:00", [
            attempt(id, "11:01:00", Option.none()),
          ]),
          repository: repo,
          itemKey: gitHubItemKey(repo, number),
        });
      const seen = running("running-seen", repository, 182);
      const unseen = running("running-unseen", hidden, 183);
      const reads: Array<string> = [];
      const layer = deskLayer(
        {
          runs: [seen, unseen],
          unconfirmed: [],
          item: (key) =>
            key !== seen.itemKey || reads.includes(key)
              ? Effect.die(`the desk reads ${key}, which is hidden or already read`)
              : Effect.sync(() => {
                  reads.push(key);
                  return Option.none();
                }),
        },
        fixedInstanceLayer(loaded),
      );
      yield* Effect.gen(function* () {
        const { desk } = yield* OperatorObservation;
        const nothing = yield* desk.pipe(Effect.provideService(RequestPermissions, []));
        assert.deepStrictEqual(nothing.running, []);
        assert.deepStrictEqual(reads, []);

        const viewer = RoleBinding.make({
          name: "viewer",
          member: GitHubUserId.make(1),
          role: "viewer",
          scope: ProjectScope.make({ project: ProjectId.make("visible") }),
        }).permissions;
        const visible = yield* desk.pipe(Effect.provideService(RequestPermissions, viewer));
        assert.sameMembers(
          visible.running.map(({ run }) => run.id),
          ["running-8", "running-20", "running-seen"].map((id) => RunId.make(id)),
        );
        assert.deepStrictEqual(reads, [seen.itemKey]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("shows when the GitHub plugin last finished reading each repository", () =>
    Effect.gen(function* () {
      const observation = yield* OperatorObservation;
      const polls = (desk: DeskView) =>
        desk.polls.map(({ repository: name, polledAt }) => [name, polledAt]);
      const unread = yield* observation.desk;
      assert.deepStrictEqual(polls(unread), [[repository, null]]);

      yield* TestClock.setTime(time("11:59:00").pipe(DateTime.toEpochMillis));
      yield* (yield* SourceStatus).completed(gitHubPluginName, repository);
      const read = yield* observation.desk;
      assert.deepStrictEqual(polls(read), [[repository, "2026-10-20T11:59:00.000Z"]]);
    }).pipe(Effect.provide(Layer.merge(deskLayer(), SourceStatus.layer))),
  );

  it.effect(
    "leaves a running Run out of the usage for a caller who can't read its repository",
    () =>
      Effect.gen(function* () {
        const hidden = RepositoryName.make("acme/hidden");
        const loaded = LoadedInstance.make({
          ...(yield* instance),
          loops: [],
          config: yield* Schema.decodeEffect(UsineConfig)({
            version: 2,
            repos: [{ name: repository }, { name: hidden }],
            projects: [
              { id: "visible", name: "Visible", repositories: [repository] },
              { id: "hidden", name: "Hidden", repositories: [hidden] },
            ],
          }),
        });
        const hiddenRun = RunSummary.make({
          ...summary("running-hidden", 1, RunState.Running.make(), "11:00:00", [
            attempt("running-hidden", "11:01:00", Option.none()),
          ]),
          repository: hidden,
          itemKey: gitHubItemKey(hidden, 1),
        });
        const usageFor = (grants: RoleBinding["permissions"]) =>
          Effect.gen(function* () {
            const { usage } = yield* (yield* OperatorObservation).desk;
            return [usage.measured, usage.tokens, usage.cost?.usd ?? null];
          }).pipe(Effect.provideService(RequestPermissions, grants));
        yield* Effect.gen(function* () {
          const viewer = RoleBinding.make({
            name: "viewer",
            member: GitHubUserId.make(1),
            role: "viewer",
            scope: ProjectScope.make({ project: ProjectId.make("visible") }),
          }).permissions;
          // The two visible Runs are running-8 and running-20.
          const visible = yield* usageFor(viewer);
          assert.deepStrictEqual(visible, [2, 2_000, 1]);
          const desk = yield* (yield* OperatorObservation).desk;
          assert.deepStrictEqual(
            [desk.usage.measured, desk.usage.tokens, desk.usage.cost?.usd],
            [3, 1_002_000, 41],
          );
        }).pipe(
          Effect.provide(
            deskLayer(
              {
                runs: [hiddenRun],
                unconfirmed: [],
                item: () => Effect.succeedNone,
                reports: (attemptId) =>
                  attemptId === AttemptId.make("running-hidden-attempt")
                    ? tokenReports(attemptId, 1_000_000, 40)
                    : tokenReports(attemptId, 1_000, 0.5),
              },
              fixedInstanceLayer(loaded),
            ),
          ),
        );
      }),
  );

  /**
   * Catches a total of only the last Attempt or the first session, and a Run that counts as priced
   * with an unpriced session or before its first report.
   */
  it.effect("sums every session of every Attempt and prices only the Runs with every price", () => {
    const retried = summary("running-retried", 1, RunState.Running.make(), "11:00:00", [
      Attempt.make({
        ...attempt(
          "running-retried",
          "11:01:00",
          Option.some(
            AttemptFailed.make({ failure: AgentFailure.make({ message: "Timed out." }) }),
          ),
          Option.some("11:10:00"),
        ),
        id: AttemptId.make("running-retried-first"),
      }),
      Attempt.make({
        ...attempt("running-retried", "11:11:00", Option.none()),
        number: AttemptNumber.make(2),
      }),
    ]);
    const unreported = summary("running-unreported", 2, RunState.Running.make(), "11:00:00", [
      attempt("running-unreported", "11:01:00", Option.none()),
    ]);
    const sessions = new Map<string, Parameters<typeof sessionReports>[1]>([
      ["running-retried-first", [{ tokens: 1_000, usd: 1, pool: "apiKeys" }]],
      ["running-retried-attempt", [{ tokens: 2_000, usd: 2, pool: "apiKeys" }]],
      [
        "running-8-attempt",
        [
          { tokens: 4_000, usd: 4, pool: "apiKeys" },
          { tokens: 8_000, usd: null, pool: "apiKeys" },
        ],
      ],
      ["running-20-attempt", [{ tokens: 16_000, usd: 8, pool: "claudePlan" }]],
    ]);
    return Effect.gen(function* () {
      const { usage } = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        [usage.measured, usage.tokens, usage.cost?.priced, usage.cost?.usd, usage.cost?.estimate],
        [4, 31_000, 2, 11, true],
      );
    }).pipe(
      Effect.provide(
        deskLayer({
          runs: [retried, unreported],
          unconfirmed: [],
          reports: (attemptId) =>
            Effect.succeed(sessionReports(attemptId, sessions.get(attemptId) ?? [])),
        }),
      ),
    );
  });

  /** Catches a desk that reads the usage of all running Runs from the store at once. */
  it.effect("reads the usage of at most four Runs at a time", () => {
    const more = [1, 2, 3].map((item) =>
      summary(`running-more-${item}`, item, RunState.Running.make(), "11:00:00", [
        attempt(`running-more-${item}`, "11:01:00", Option.none()),
      ]),
    );
    let reading = 0;
    let most = 0;
    return Effect.gen(function* () {
      const observation = yield* OperatorObservation;
      const loading = yield* Effect.forkChild(observation.desk);
      yield* TestClock.adjust("1 minute");
      const { usage } = yield* Fiber.join(loading);
      assert.strictEqual(usage.measured, 5);
      assert.strictEqual(most, 4);
    }).pipe(
      Effect.provide(
        deskLayer({
          runs: more,
          unconfirmed: [],
          reports: (attemptId) =>
            Effect.gen(function* () {
              reading += 1;
              most = Math.max(most, reading);
              yield* Effect.sleep("1 second");
              reading -= 1;
              return sessionReports(attemptId, [{ tokens: 1_000, usd: 0.5 }]);
            }),
        }),
      ),
    );
  });

  it.effect("keeps the desk and the other Runs' usage when one Run's usage can't be read", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.running.map(({ run }) => run.id),
        [RunId.make("running-8"), RunId.make("running-20")],
      );
      assert.deepStrictEqual(
        [desk.usage.measured, desk.usage.tokens, desk.usage.cost?.usd],
        [1, 1_000, 0.5],
      );
      assert.deepStrictEqual(warnings, [
        [
          "Could not read the usage of a running Run; the desk's usage leaves it out",
          { runId: RunId.make("running-20"), errorTag: "EnginePersistenceError" },
        ],
      ]);
    }).pipe(
      Effect.withLogger(logger),
      Effect.provide(
        deskLayer({
          runs: [],
          unconfirmed: [],
          reports: (attemptId) =>
            attemptId === AttemptId.make("running-20-attempt")
              ? Effect.fail(
                  EnginePersistenceError.make({ operation: "read transcript", cause: "locked" }),
                )
              : tokenReports(attemptId, 1_000, 0.5),
        }),
      ),
    );
  });
});

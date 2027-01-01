import { AttemptSummary } from "@usine/engine/run-reader";
import { LocalWorker, ExeDevWorker } from "@usine/config/factory";
import { testAppLayer } from "./support/github-app.ts";
import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ParentSession, TextOutput } from "@usine/core/agent/session";
import { Attempt, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AgentFailure } from "@usine/core/attempt/failure";
import { AttemptFailed } from "@usine/core/attempt/outcome";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Step, StepName } from "@usine/core/step";
import { BotLogin, WorkerName, type WriterLogin } from "@usine/core/worker";
import { BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import { type Application, LoopLabelRecord, EffectApplications } from "@usine/engine/effects";
import { EffectKey, GITHUB_LABELS } from "@usine/core/effect";
import { GitHubLabelName } from "@usine/core/label";
import { RunReader, RunSnapshot, RunSummary } from "@usine/engine/run-reader";
import { TranscriptEntry, TranscriptSequence } from "@usine/engine/transcript";
import {
  Commented,
  GitHubItemHistory,
  type ItemChange,
  LabelAdded,
  LabelRemoved,
} from "@usine/github/item-history";
import { RepositoryLabel, RepositoryLabelColor, RepositoryLabelName } from "@usine/github/polling";
import { GitHubIdentity, PersonalWriter } from "@usine/github/identity";
import { OperatorLogin } from "@usine/core/operator";
import { WriterAccount, WriterAccountId } from "@usine/core/worker";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { RunGitHubChanges } from "../src/operator/github-changes/github-changes.ts";
import type { RunGitHubChangesView } from "@usine/api/run";
import { gitHubItemKey } from "@usine/github/item";

const appActor = BotLogin.make("usine-test[bot]");
const exeActor = BotLogin.make("exe-dev-github-integration[bot]");
const localWorker = LocalWorker.make({
  name: WorkerName.make("usine-worker-1"),
  kind: "local",
  maxConcurrentAttempts: 1,
});
const exeWorker = ExeDevWorker.make({
  name: WorkerName.make("exe-one"),
  kind: "exe.dev",
  maxConcurrentAttempts: 1,
});
const workers = [localWorker, exeWorker];

const repository = RepositoryName.make("basaltbytes/usine");
const itemKey = gitHubItemKey(repository, 247);
const runId = RunId.make("d4ca1525f463fad8df76328db85a7611");
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  options: { effort: Effort.make("medium") },
});
const agent = Agent.make({
  name: AgentName.make("developer"),
  brain,
  persona: AgentPersona.make("Implement the issue."),
});
const time = (iso: string) => DateTime.makeUnsafe(iso);
const failed = Option.some(
  AttemptFailed.make({ failure: AgentFailure.make({ message: "Baseline gate blocked." }) }),
);
const attempt = (
  owner: RunId,
  number: number,
  startedAt: string,
  end: { readonly endedAt: string | null; readonly live?: boolean },
) =>
  Attempt.make({
    id: AttemptId.make(`${owner}/implement/${number}`),
    runId: owner,
    stepName: StepName.make("implement"),
    worker: WorkerName.make("usine-worker-1"),
    number: AttemptNumber.make(number),
    brain,
    task: AttemptTask.make("Implement #247."),
    agent: agent.name,
    operatorIntervened: false,
    parentModel: Option.none(),
    startedAt: time(startedAt),
    outcome: end.live === true ? Option.none() : failed,
    endedAt: end.endedAt === null ? Option.none() : Option.some(time(end.endedAt)),
    salvage: Option.none(),
  });

// The first Attempt ended before end times were recorded; its last transcript row ends it.
const first = attempt(runId, 1, "2026-10-15T19:30:39.216Z", { endedAt: null });
const second = attempt(runId, 2, "2026-10-16T09:46:08.415Z", {
  endedAt: "2026-10-16T09:48:17.274Z",
});
const third = attempt(runId, 3, "2026-10-16T13:02:00.345Z", { endedAt: null, live: true });
const reviewRunId = RunId.make("review-run");
const review = attempt(reviewRunId, 1, "2026-10-16T13:04:00.000Z", {
  endedAt: "2026-10-16T13:06:00.000Z",
});

const step = (owner: RunId) =>
  Step.make({ runId: owner, name: StepName.make("implement"), result: Option.none() });
const run = (owner: RunId, loop: string) =>
  Run.make({
    id: owner,
    eventId: EventId.make(`event-${owner}`),
    loop: LoopName.make(loop),
    state: RunState.Running.make(),
    openedAt: time("2026-10-15T19:30:21.965Z"),
  });
const snapshot = (attempts: ReadonlyArray<Attempt>) =>
  RunSnapshot.make({
    event: Event.make({
      id: EventId.make(`event-${runId}`),
      dedupKey: DedupKey.make(`event-${runId}`),
      payload: { number: 247 },
      receivedAt: time("2026-10-15T19:30:21.965Z"),
    }),
    itemKey,
    run: run(runId, "start-dev"),
    step: step(runId),
    attempts,
    resolvedFailureAttemptId: Option.none(),
    closedAt: Option.none(),
    approval: Option.none(),
    runAgain: Option.none(),
    repository,
    revision: RepositoryRevision.make("main"),
    task: AttemptTask.make("Implement #247."),
    agent,
    openedWith: agent,
    permissions: "write",
  });
const reviewRun = RunSummary.make({
  itemKey,
  run: run(reviewRunId, "review-issue"),
  pullRequestUrl: null,
  attempts: [AttemptSummary.make(review)],
  resolvedFailureAttemptId: Option.none(),
  closedAt: Option.none(),
  approval: Option.none(),
  runAgain: Option.none(),
  repository,
  agent,
});

const parent = ParentSession.make({
  id: AgentSessionId.make("parent"),
  agent: agent.name,
  brain,
});
const lastRow = TranscriptEntry.make({
  sequence: TranscriptSequence.make(19171),
  attemptId: first.id,
  direction: "outbound",
  envelope: AttemptChannel.OutboundEnvelope.make({
    version: AttemptChannel.PROTOCOL_VERSION,
    attemptId: first.id,
    sequence: AttemptChannel.Sequence.make(1),
    sentAt: time("2026-10-15T19:55:19.808Z"),
    payload: AttemptChannel.SessionEvent.make({
      event: TextOutput.make({ session: parent, text: "Recorded the blocker on #247." }),
    }),
  }),
  receivedAt: time("2026-10-15T19:55:19.808Z"),
});

const label = (name: string, color: string) =>
  RepositoryLabel.make({
    name: RepositoryLabelName.make(name),
    color: RepositoryLabelColor.make(color),
    description: Option.none(),
  });
const comment = (at: string, id: number) =>
  Commented.make({
    at: time(at),
    url: `https://github.com/basaltbytes/usine/issues/247#issuecomment-${id}`,
  });
const appChanges: ReadonlyArray<ItemChange> = [
  // The operator's swap, before the first Attempt started.
  LabelAdded.make({ at: time("2026-10-15T19:28:13Z"), label: label("ready-for-agent", "1f883d") }),
  // GitHub records seconds, so this is the second the first Attempt started.
  LabelRemoved.make({
    at: time("2026-10-15T19:30:39Z"),
    label: label("ready-for-agent", "1f883d"),
  }),
  LabelAdded.make({
    at: time("2026-10-15T19:31:31Z"),
    label: label("agent-in-progress", "fbca04"),
  }),
  comment("2026-10-15T19:55:08Z", 6201011438),
  LabelRemoved.make({
    at: time("2026-10-15T19:55:11Z"),
    label: label("agent-in-progress", "fbca04"),
  }),
  // Between Attempts: no Attempt was running.
  comment("2026-10-16T09:00:00Z", 1),
  LabelAdded.make({
    at: time("2026-10-16T09:46:55Z"),
    label: label("agent-in-progress", "fbca04"),
  }),
  // The Agent removes a label seconds before the Board move below also removes it.
  LabelRemoved.make({
    at: time("2026-10-16T09:47:05Z"),
    label: label("agent-in-progress", "fbca04"),
  }),
  // The Board move's label, recorded at the second the move was.
  LabelAdded.make({ at: time("2026-10-16T09:47:10Z"), label: label("ready-for-review", "0e8a16") }),
  // The Agent's label, inside the move's span but not one the move sent.
  LabelAdded.make({ at: time("2026-10-16T09:47:11Z"), label: label("needs-operator", "d93f0b") }),
  comment("2026-10-16T09:48:00Z", 6212798620),
  comment("2026-10-16T13:03:00Z", 2),
  // While the review Run's Attempt also worked on the Item.
  comment("2026-10-16T13:05:08Z", 6216129425),
];

// The operator moved the card while the second Attempt worked on the Item.
const boardMove = BoardMoveRecord.make({
  repository,
  itemKey,
  at: time("2026-10-16T09:47:10.250Z"),
  fromLane: "In progress",
  toLane: "Review",
  added: ["ready-for-review"],
  removed: ["agent-in-progress", "ready-for-agent"],
});

const loopLabelRecord = (
  owner: Attempt,
  moment: "start" | "question",
  at: string,
  added: ReadonlyArray<string>,
  removed: ReadonlyArray<string>,
) =>
  LoopLabelRecord.make({
    runId: owner.runId,
    attemptId: owner.id,
    loop: LoopName.make("start-dev"),
    repository,
    itemKey,
    moment,
    at: time(at),
    added: added.map((name) => GitHubLabelName.make(name)),
    removed: removed.map((name) => GitHubLabelName.make(name)),
    state: "applied",
    failure: Option.none(),
  });

const testLayer = (
  current: Ref.Ref<RunSnapshot>,
  requests: Ref.Ref<ReadonlyArray<string>>,
  timelines: ReadonlyMap<WriterLogin, ReadonlyArray<ItemChange>> = new Map([
    [appActor, appChanges],
  ]),
  loopLabelChanges: ReadonlyArray<LoopLabelRecord> = [],
  identity: Layer.Layer<GitHubIdentity> = testAppLayer,
  applications: ReadonlyArray<Application> = [],
) => {
  const reader = Layer.succeed(RunReader)({
    openingRuns: () => Effect.succeed(new Map()),
    runForEvent: () => Effect.die("unused"),
    ciFixRuns: () => Effect.succeed(new Map()),
    latestPoolRateLimits: Effect.succeed([]),
    inspect: () => Ref.get(current),
    summary: () => Effect.die("unused"),
    evidence: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
    closed: () => Effect.die("unused"),
    closedSince: () => Effect.die("unused"),
    board: () => Effect.die("unused"),
    forItems: () =>
      Ref.get(current).pipe(
        Effect.map((saved) => [
          RunSummary.make({
            itemKey,
            run: saved.run,
            pullRequestUrl: null,
            attempts: saved.attempts.map((attempt) => AttemptSummary.make(attempt)),
            resolvedFailureAttemptId: Option.none(),
            closedAt: Option.none(),
            approval: Option.none(),
            runAgain: Option.none(),
            repository,
            agent,
          }),
          reviewRun,
        ]),
      ),
    events: () => Effect.die("unused"),
    revision: Effect.die("unused"),
    transcript: (query) => Effect.succeed(query.attemptId === first.id ? [lastRow] : []),
    attemptsByWorker: Effect.die("unused"),
    sightings: () => Effect.die("unused"),
  });
  const history = Layer.succeed(GitHubItemHistory)({
    writerChanges: (_repository, _item, since, actor) =>
      Ref.update(requests, (sent) => [...sent, DateTime.formatIso(since)]).pipe(
        Effect.as(
          (timelines.get(actor) ?? []).filter(({ at }) =>
            DateTime.isGreaterThanOrEqualTo(at, since),
          ),
        ),
      ),
  });
  const boardMoves = Layer.succeed(BoardMoves)({
    record: () => Effect.die("unused"),
    answer: () => Effect.die("unused"),
    onItem: (key, since) =>
      Effect.succeed(
        [boardMove].filter(
          (move) => move.itemKey === key && DateTime.isGreaterThanOrEqualTo(move.at, since),
        ),
      ),
  });
  const loopLabels = Layer.succeed(EffectApplications)({
    history: () => Effect.succeed(applications),
    expansionFailures: Effect.succeed([]),
    failures: Effect.succeed([]),
    failed: () => Effect.die("unused"),
    onItem: (key, since) =>
      Effect.succeed(
        loopLabelChanges.filter(
          (change) => change.itemKey === key && DateTime.isGreaterThanOrEqualTo(change.at, since),
        ),
      ),
  });
  return RunGitHubChanges.layer.pipe(
    Layer.provide(Layer.mergeAll(reader, history, boardMoves, loopLabels, identity)),
  );
};

const summary = (view: RunGitHubChangesView) =>
  view.attempts.map(({ changes }) =>
    changes.map((change) => {
      if (change._tag === "ToolAction") return change.tool;
      if (change._tag === "EffectApplied") return change.effect;
      if (change._tag === "BoardMoved")
        return `${change.at} ${change._tag} ${change.fromLane} -> ${change.toLane}`;
      if (change._tag === "LoopLabelsChanged")
        return [
          `${change.at} ${change._tag} ${change.moment}`,
          ...change.added.map(({ name }) => `+${name}`),
          ...change.removed.map(({ name }) => `-${name}`),
        ].join(" ");
      return change._tag === "LabelAdded" || change._tag === "LabelRemoved"
        ? `${change.at} ${change._tag} ${change.label.name} #${change.label.color}`
        : `${change.at} ${change._tag} ${change.url.split("#")[1]}`;
    }),
  );

describe("RunGitHubChanges", () => {
  it.effect("recomputes settled attribution when an overlapping worker's identity changes", () =>
    Effect.gen(function* () {
      const settled = Attempt.make({
        ...third,
        worker: exeWorker.name,
        outcome: failed,
        endedAt: Option.some(time("2026-10-16T13:07:00Z")),
      });
      const current = yield* Ref.make(snapshot([settled]));
      const requests = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
      yield* Effect.gen(function* () {
        const changes = yield* RunGitHubChanges;
        const snapshot = yield* changes.read([exeWorker], runId);
        assert.deepStrictEqual(summary(snapshot), [[]]);
        const known = yield* changes.read(workers, runId);
        assert.deepStrictEqual(summary(known), [
          ["2026-10-16T13:05:08.000Z Commented issuecomment-51"],
        ]);
        const fetched = yield* Ref.get(requests);
        const currentSnapshot = yield* changes.read([exeWorker, localWorker], runId);
        assert.deepStrictEqual(summary(currentSnapshot), summary(known));
        const requestsState = yield* Ref.get(requests);
        assert.deepStrictEqual(requestsState, fetched);
        const nextSnapshot = yield* changes.read([exeWorker], runId);
        assert.deepStrictEqual(summary(nextSnapshot), [[]]);
        const updatedSnapshot = yield* changes.read(
          [exeWorker, ExeDevWorker.make({ ...localWorker, kind: "exe.dev" })],
          runId,
        );
        assert.deepStrictEqual(summary(updatedSnapshot), [[]]);
        const latestSnapshot = yield* changes.read(workers, runId);
        assert.deepStrictEqual(summary(latestSnapshot), summary(known));
      }).pipe(
        Effect.provide(
          testLayer(
            current,
            requests,
            new Map([[exeActor, [comment("2026-10-16T13:05:08Z", 51)]]]),
          ),
        ),
      );
    }),
  );

  it.effect(
    "places the App's changes in the one Attempt at work, a Board move's as the operator's, and caches settled Attempts",
    () =>
      Effect.gen(function* () {
        const current = yield* Ref.make(snapshot([first, second, third]));
        const requests = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
        yield* Effect.gen(function* () {
          const changes = yield* RunGitHubChanges;
          const read = yield* changes.read(workers, runId);
          assert.deepStrictEqual(summary(read), [
            [
              "2026-10-15T19:30:39.000Z LabelRemoved ready-for-agent #1f883d",
              "2026-10-15T19:31:31.000Z LabelAdded agent-in-progress #fbca04",
              "2026-10-15T19:55:08.000Z Commented issuecomment-6201011438",
              "2026-10-15T19:55:11.000Z LabelRemoved agent-in-progress #fbca04",
            ],
            [
              "2026-10-16T09:46:55.000Z LabelAdded agent-in-progress #fbca04",
              "2026-10-16T09:47:05.000Z LabelRemoved agent-in-progress #fbca04",
              "2026-10-16T09:47:10.250Z BoardMoved In progress -> Review",
              "2026-10-16T09:47:11.000Z LabelAdded needs-operator #d93f0b",
              "2026-10-16T09:48:00.000Z Commented issuecomment-6212798620",
            ],
            ["2026-10-16T13:03:00.000Z Commented issuecomment-2"],
          ]);
          const requestsState = yield* Ref.get(requests);
          assert.deepStrictEqual(requestsState, ["2026-10-15T19:30:39.000Z"]);

          // Ended Attempts come from the cache; GitHub is asked only about the live one.
          const currentSnapshot = yield* changes.read(workers, runId);
          assert.deepStrictEqual(summary(currentSnapshot), summary(read));

          assert.deepStrictEqual((yield* Ref.get(requests)).slice(1), ["2026-10-16T13:02:00.000Z"]);

          // A recently ended Attempt is read again until GitHub's record is final.
          yield* Ref.set(
            current,
            snapshot([
              first,
              second,
              attempt(runId, 3, "2026-10-16T13:02:00.345Z", { endedAt: "2026-10-16T13:09:30Z" }),
            ]),
          );
          yield* changes.read(workers, runId);
          yield* TestClock.adjust("1 minute");
          yield* changes.read(workers, runId);
          yield* changes.read(workers, runId);

          assert.strictEqual((yield* Ref.get(requests)).length, 4);
        }).pipe(Effect.provide(testLayer(current, requests)));
      }),
  );

  it.effect("shows the label changes usine made for the Loop apart from the Agent's", () =>
    Effect.gen(function* () {
      const current = yield* Ref.make(snapshot([second]));
      const requests = yield* Ref.make<ReadonlyArray<string>>([]);
      const timeline: ReadonlyArray<ItemChange> = [
        LabelRemoved.make({
          at: time("2026-10-16T09:46:08Z"),
          label: label("ready-for-agent", "1f883d"),
        }),
        LabelAdded.make({
          at: time("2026-10-16T09:46:09Z"),
          label: label("agent-in-progress", "fbca04"),
        }),
        LabelAdded.make({
          at: time("2026-10-16T09:47:00Z"),
          label: label("needs-operator", "d93f0b"),
        }),
        // After the Attempt ended with its question.
        LabelAdded.make({
          at: time("2026-10-16T09:48:18Z"),
          label: label("ready-for-agent", "1f883d"),
        }),
      ];
      const record = loopLabelRecord;
      const records = [
        record(
          second,
          "start",
          "2026-10-16T09:46:08.500Z",
          ["agent-in-progress"],
          ["ready-for-agent"],
        ),
        // The Item already had none of these labels, so GitHub recorded no change.
        record(second, "question", "2026-10-16T09:48:17.400Z", [], ["agent-in-progress-old"]),
        record(second, "question", "2026-10-16T09:48:17.500Z", ["ready-for-agent"], []),
      ];
      yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
      yield* Effect.gen(function* () {
        const changes = yield* RunGitHubChanges;
        const read = yield* changes.read(workers, runId);
        assert.deepStrictEqual(summary(read), [
          [
            "2026-10-16T09:46:08.500Z LoopLabelsChanged start +agent-in-progress -ready-for-agent",
            "2026-10-16T09:47:00.000Z LabelAdded needs-operator #d93f0b",
            "2026-10-16T09:48:17.500Z LoopLabelsChanged question +ready-for-agent",
          ],
        ]);
      }).pipe(
        Effect.provide(testLayer(current, requests, new Map([[appActor, timeline]]), records)),
      );
    }),
  );

  it.effect(
    "gives usine only the changes that its record's Attempt sent in the same direction within the record's span",
    () =>
      Effect.gen(function* () {
        const later = attempt(runId, 3, "2026-10-16T13:02:00.345Z", {
          endedAt: "2026-10-16T13:04:00Z",
        });
        const current = yield* Ref.make(snapshot([second, later]));
        const requests = yield* Ref.make<ReadonlyArray<string>>([]);
        const timeline: ReadonlyArray<ItemChange> = [
          // Before the record's span: more than 1 second before its second.
          LabelAdded.make({
            at: time("2026-10-16T09:46:18Z"),
            label: label("agent-in-progress", "fbca04"),
          }),
          LabelRemoved.make({
            at: time("2026-10-16T09:46:20Z"),
            label: label("ready-for-agent", "1f883d"),
          }),
          LabelAdded.make({
            at: time("2026-10-16T09:46:21Z"),
            label: label("agent-in-progress", "fbca04"),
          }),
          // Inside the span, but the record removes this label.
          LabelAdded.make({
            at: time("2026-10-16T09:46:25Z"),
            label: label("ready-for-agent", "1f883d"),
          }),
          // After the span: more than 10 seconds after the record.
          LabelRemoved.make({
            at: time("2026-10-16T09:46:40Z"),
            label: label("ready-for-agent", "1f883d"),
          }),
          LabelRemoved.make({
            at: time("2026-10-16T13:02:00Z"),
            label: label("ready-for-agent", "1f883d"),
          }),
          LabelAdded.make({
            at: time("2026-10-16T13:02:01Z"),
            label: label("agent-in-progress", "fbca04"),
          }),
        ];
        const records = [
          loopLabelRecord(
            second,
            "start",
            "2026-10-16T09:46:20.500Z",
            ["agent-in-progress"],
            ["ready-for-agent"],
          ),
          loopLabelRecord(
            later,
            "start",
            "2026-10-16T13:02:00.500Z",
            ["agent-in-progress"],
            ["ready-for-agent"],
          ),
        ];
        yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
        yield* Effect.gen(function* () {
          const changes = yield* RunGitHubChanges;
          const read = yield* changes.read(workers, runId);
          assert.deepStrictEqual(summary(read), [
            [
              "2026-10-16T09:46:18.000Z LabelAdded agent-in-progress #fbca04",
              "2026-10-16T09:46:20.500Z LoopLabelsChanged start +agent-in-progress -ready-for-agent",
              "2026-10-16T09:46:25.000Z LabelAdded ready-for-agent #1f883d",
              "2026-10-16T09:46:40.000Z LabelRemoved ready-for-agent #1f883d",
            ],
            [
              "2026-10-16T13:02:00.500Z LoopLabelsChanged start +agent-in-progress -ready-for-agent",
            ],
          ]);
        }).pipe(
          Effect.provide(testLayer(current, requests, new Map([[appActor, timeline]]), records)),
        );
      }),
  );

  it.effect("names the pull request, not an opened issue, for a label change at ci_green", () =>
    Effect.gen(function* () {
      const current = yield* Ref.make(snapshot([second]));
      const requests = yield* Ref.make<ReadonlyArray<string>>([]);
      const pullRequest = gitHubItemKey(repository, 300);
      const green: Application = {
        applicationId: 1,
        applicationKey: EffectKey.make("green"),
        runId,
        attemptId: second.id,
        loopName: LoopName.make("start-dev"),
        repository,
        moment: "ci_green",
        outcome: Option.none(),
        effect: GITHUB_LABELS,
        origin: "ci",
        targetKey: Option.some(pullRequest),
        targetJson: Option.none(),
        argsJson: { add: ["ready-for-review"], remove: [] },
        reverts: Option.none(),
        deferred: false,
        startedAt: time("2026-10-16T09:48:17.500Z"),
        state: "applied",
        failure: null,
        endedAt: time("2026-10-16T09:48:18.000Z"),
      };
      yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
      const read = yield* Effect.flatMap(RunGitHubChanges, (changes) =>
        changes.read(workers, runId),
      ).pipe(Effect.provide(testLayer(current, requests, new Map(), [], testAppLayer, [green])));
      assert.deepStrictEqual(
        read.attempts.flatMap(({ changes }) =>
          changes.flatMap((change) => (change._tag === "LoopLabelsChanged" ? [change.target] : [])),
        ),
        [pullRequest],
      );
    }),
  );

  it.effect(
    "with a personal identity, shows usine's recorded label changes and the Agent's signed comments, and leaves out the operator's own label changes",
    () =>
      Effect.gen(function* () {
        const operator = OperatorLogin.make("octocat");
        const personal = Layer.mock(GitHubIdentity)({
          kind: "personal",
          writer: Effect.succeed(
            PersonalWriter.make({
              account: WriterAccount.make({ login: operator, id: WriterAccountId.make(583231) }),
              source: "gh",
            }),
          ),
        });
        const current = yield* Ref.make(snapshot([second]));
        const requests = yield* Ref.make<ReadonlyArray<string>>([]);
        // The history service already left out the operator's unsigned comments.
        const timeline: ReadonlyArray<ItemChange> = [
          LabelRemoved.make({
            at: time("2026-10-16T09:46:08Z"),
            label: label("ready-for-agent", "1f883d"),
          }),
          LabelAdded.make({
            at: time("2026-10-16T09:46:09Z"),
            label: label("agent-in-progress", "fbca04"),
          }),
          // The operator labeled the Item on GitHub while the Attempt worked.
          LabelAdded.make({
            at: time("2026-10-16T09:47:00Z"),
            label: label("needs-operator", "d93f0b"),
          }),
          // The Board move's label.
          LabelAdded.make({
            at: time("2026-10-16T09:47:10Z"),
            label: label("ready-for-review", "0e8a16"),
          }),
          comment("2026-10-16T09:48:00Z", 6212798620),
        ];
        const records = [
          loopLabelRecord(
            second,
            "start",
            "2026-10-16T09:46:08.500Z",
            ["agent-in-progress"],
            ["ready-for-agent"],
          ),
        ];
        yield* time("2026-10-16T13:10:00Z").pipe(DateTime.toEpochMillis, TestClock.setTime);
        yield* Effect.gen(function* () {
          const changes = yield* RunGitHubChanges;
          const read = yield* changes.read([localWorker], runId);
          assert.deepStrictEqual(summary(read), [
            [
              "2026-10-16T09:46:08.500Z LoopLabelsChanged start +agent-in-progress -ready-for-agent",
              "2026-10-16T09:47:10.250Z BoardMoved In progress -> Review",
              "2026-10-16T09:48:00.000Z Commented issuecomment-6212798620",
            ],
          ]);
        }).pipe(
          Effect.provide(
            testLayer(current, requests, new Map([[operator, timeline]]), records, personal),
          ),
        );
      }),
  );
});

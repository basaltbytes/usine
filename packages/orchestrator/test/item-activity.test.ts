// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActivitySequence, type ActivityType } from "@usine/core/activity";
import { BoundEffect, EffectRefusedError, GITHUB_LABELS } from "@usine/core/effect";
import { InstanceDirectory } from "@usine/core/instance";
import { type ItemKey, rawItemRef } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { ActivityLog } from "@usine/engine/activity";
import { type BoardMoveId, BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import {
  EffectApplications,
  EffectRunner,
  type LoopLabelRecord,
  LoopEffects,
  type PreparedEffect,
  templateRun,
} from "@usine/engine/effects";
import { RunEngine, Submission } from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { GitHubApiError } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { gitHubItemKey } from "@usine/github/item";
import { type GitHubItemKind, gitHubPluginName, kindStream } from "@usine/github/items";
import { DateTime, Effect, FileSystem, Layer, Option, Schedule, type Schema } from "effect";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { gitHubItemActivityLayer } from "../src/activity/item-activity.ts";
import { submission } from "./local-worker/support.ts";
import { testAppLayer, testPersonalIdentity } from "./support/github-app.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const head = "a".repeat(40);
const gitHubTime = (at: DateTime.Utc) => DateTime.formatIso(at).replace(/\.\d+Z$/u, "Z");

/** Takes each attempt and never ends it, so a run stays where its start effects left it. */
const endlessExecutor = Layer.succeed(StepExecutor)({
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
  execute: () => Effect.never,
});

/** Swaps `ready` for `In Progress` on the item. */
const labelSwap = (itemKey: ItemKey): PreparedEffect => ({
  bound: BoundEffect.make({
    effect: GITHUB_LABELS,
    args: { add: ["In Progress"], remove: ["ready"] },
    target: Option.some(rawItemRef(itemKey)),
  }),
  idempotent: true,
  refusal: Option.none(),
});

/** Loops that make the swap when a run starts, and send it with `apply`. */
const startLabels = (apply: LoopEffects["Service"]["apply"]) =>
  Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    declared: ({ itemKey }, { moment }) =>
      Effect.succeedSome(moment === "start" ? [labelSwap(itemKey)] : []),
    apply,
  });

/** An App whose account usine can't read. */
const unknownAccount = Layer.mock(GitHubIdentity)({
  kind: "app",
  writer: Effect.fail(
    GitHubApiError.make({
      operation: "discover-installation",
      status: Option.some(503),
      message: "GitHub is unavailable",
    }),
  ),
});

interface Fixture {
  readonly identity?: Layer.Layer<GitHubIdentity>;
  readonly effects?: Layer.Layer<LoopEffects>;
}

/** An engine in `folder` whose log reads GitHub payloads, by default as the App `usine-test`. */
const engineIn = (
  folder: string,
  { identity = testAppLayer, effects = LoopEffects.none }: Fixture = {},
) =>
  engineLayer(InstanceDirectory.make(folder)).pipe(
    Layer.provide([catalogPools, endlessExecutor, alwaysHoldsLayer, effects]),
    Layer.provide(gitHubItemActivityLayer.pipe(Layer.provide(identity))),
    Layer.fresh,
  );

/** Runs `test` on the engine of a new folder. */
const withEngine = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<ReturnType<typeof engineLayer>>>,
  fixture: Fixture = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-item-activity-",
    });
    return yield* test.pipe(Effect.provide(engineIn(folder, fixture)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** Starts a run on the item and returns its label write, once that is in `state`. */
const labelWriteOfRun = Effect.fn("labelWriteOfRun")(function* (
  number: number,
  state: LoopLabelRecord["state"],
) {
  const engine = yield* RunEngine;
  const effects = yield* EffectApplications;
  const itemKey = gitHubItemKey(repository, number);
  yield* engine.submit(Submission.make({ ...submission(number), repository, itemKey }));
  const writes = yield* effects.onItem(itemKey, DateTime.makeUnsafe(0)).pipe(
    Effect.repeat({
      until: ([write]) => write?.state === state,
      schedule: Schedule.spaced("10 millis"),
    }),
    Effect.timeout("20 seconds"),
  );
  const [write] = writes;
  assert(write !== undefined, "the run wrote its labels");
  return write;
});

const observe = Effect.fn("observe")(function* (
  kind: GitHubItemKind,
  number: number,
  payload: Schema.JsonObject,
) {
  const items = yield* ItemProjectionWriter;
  yield* items.upsert(
    ItemProjection.make({
      itemKey: gitHubItemKey(repository, number),
      repository: Option.some(repository),
      source: gitHubPluginName,
      stream: kindStream(kind),
      ordinal: number,
      contentHash: ItemContentHash.make(jsonKey(payload)),
      payload,
    }),
  );
});

const logged = Effect.gen(function* () {
  const log = yield* ActivityLog;
  const { entries } = yield* log.page({
    cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
    limit: 100,
    scope: { _tag: "Instance" },
    // A test's runs add entries too, and they aren't of the item's payload.
    categories: Option.some(["items", "labels", "checks"]),
    project: Option.none(),
    itemKey: Option.none(),
    run: Option.none(),
    failed: Option.none(),
  });
  return entries.map(({ event, actor, at, run }) => ({
    type: event.type,
    details: event.details,
    by: Option.getOrNull(Option.map(actor, ({ kind, name }) => `${kind} ${name}`)),
    at: gitHubTime(at),
    run: Option.getOrNull(Option.map(run, String)),
  }));
});

const issue = (createdAt: DateTime.Utc, fields: Schema.JsonObject = {}): Schema.JsonObject => ({
  state: "OPEN",
  createdAt: gitHubTime(createdAt),
  updatedAt: gitHubTime(createdAt),
  closedAt: null,
  author: { login: "octocat" },
  labels: { totalCount: 0, nodes: [] },
  labelEvents: {},
  ...fields,
});
const pullRequest = (
  createdAt: DateTime.Utc,
  fields: Schema.JsonObject = {},
): Schema.JsonObject => ({
  ...issue(createdAt),
  merged: false,
  mergedAt: null,
  headRefOid: head,
  statusCheckRollup: null,
  reviews: { totalCount: 0, nodes: [] },
  ...fields,
});
const labels = (...names: ReadonlyArray<string>) => ({
  totalCount: names.length,
  nodes: names.map((name) => ({ name })),
});

const setBy = (login: string, type: "Bot" | "User", at: DateTime.Utc) => ({
  actor: { login, type },
  createdAt: gitHubTime(at),
});

describe("GitHub item activity", () => {
  it.live("logs only the new issues when it first reads a repository", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { minutes: 2 });
        for (const number of [1, 2, 3])
          yield* observe("issue", number, issue(DateTime.subtract(now, { days: number })));
        yield* observe("issue", 4, issue(created));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          {
            type: "item.opened",
            details: {},
            by: "github octocat",
            at: gitHubTime(created),
            run: null,
          },
        ]);
      }),
    ),
  );

  it.live("logs each result of the checks on a head, and nothing while they run", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        const next = "b".repeat(40);
        const read = (oid: string, state: string, fields: Schema.JsonObject = {}) =>
          observe(
            "pr",
            5,
            pullRequest(created, { headRefOid: oid, statusCheckRollup: { state }, ...fields }),
          );
        yield* read(head, "PENDING");
        yield* read(head, "FAILURE");
        // Something else changed, so the same result is read again.
        yield* read(head, "FAILURE", { title: "Renamed" });
        yield* read(head, "PENDING");
        yield* read(head, "SUCCESS");
        yield* read(next, "SUCCESS");
        yield* read(next, "EXPECTED");
        yield* read(next, "ERROR");
        const entries = yield* logged;
        assert.deepStrictEqual(
          entries.map(({ type, details, by }) => ({ type, details, by })),
          [
            { type: "checks.failed", details: { head }, by: "github GitHub" },
            { type: "checks.passed", details: { head }, by: "github GitHub" },
            { type: "checks.passed", details: { head: next }, by: "github GitHub" },
            { type: "checks.failed", details: { head: next }, by: "github GitHub" },
          ],
        );
      }),
    ),
  );

  it.live("stores an item whose payload the log can't read, without entries", () =>
    withEngine(
      Effect.gen(function* () {
        const reader = yield* ItemProjectionReader;
        const now = yield* DateTime.now;
        const unreadable = { state: "OPEN", createdAt: "yesterday" };
        yield* observe("issue", 6, unreadable);
        yield* observe("issue", 6, issue(now));
        yield* observe("issue", 6, unreadable);
        const stored = yield* reader.get(gitHubItemKey(repository, 6));
        assert.deepStrictEqual(
          Option.map(stored, ({ payload }) => payload),
          Option.some(unreadable),
        );
        const entries = yield* logged;
        assert.deepStrictEqual(entries, []);
      }),
    ),
  );

  const accept = () => Effect.void;
  const refuse = () => Effect.fail(EffectRefusedError.make({ message: "GitHub refused" }));
  const agentChange = { by: "agent developer", added: ["in progress"], removed: ["ready"] };

  it.live("credits the agent of a run with the labels that its loop changed", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created, { labels: labels("ready", "old") }));
        const write = yield* labelWriteOfRun(7, "applied");
        const minutesLater = (minutes: number) => DateTime.add(write.at, { minutes });
        yield* observe(
          "issue",
          7,
          issue(created, {
            updatedAt: gitHubTime(minutesLater(4)),
            labels: labels("in progress", "bug", "chore", "deps"),
            labelEvents: {
              "in progress": setBy("usine-test", "Bot", minutesLater(1)),
              bug: setBy("octocat", "User", minutesLater(2)),
              // A user can have the login that GitHub gives the App's bot.
              chore: setBy("usine-test", "User", minutesLater(3)),
              deps: setBy("dependabot", "Bot", minutesLater(3)),
            },
          }),
        );
        const entries = yield* logged;
        const entry = (
          by: string | null,
          minutes: number,
          added: ReadonlyArray<string>,
          removed: ReadonlyArray<string> = [],
        ) => ({
          type: "labels.changed" as const,
          details: { added, removed },
          by,
          // GitHub tells when a label was added. A removal has the time of the item's last change.
          at: gitHubTime(minutesLater(minutes)),
          run: null,
        });
        assert.sameDeepMembers(entries, [
          {
            ...entry(agentChange.by, 4, agentChange.added, agentChange.removed),
            run: String(write.runId),
          },
          entry("github octocat", 2, ["bug"]),
          entry("github usine-test", 3, ["chore"]),
          entry("github dependabot", 3, ["deps"]),
          entry(null, 4, [], ["old"]),
        ]);
      }),
      { effects: startLabels(accept) },
    ),
  );

  it.live.each([
    ["is still sending", "applying", () => Effect.never],
    ["could not send", "failed", refuse],
  ] as const)("credits no agent with a label change that its run %s", ([, state, apply]) =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created, { labels: labels("ready") }));
        const write = yield* labelWriteOfRun(7, state);
        yield* observe(
          "issue",
          7,
          issue(created, { updatedAt: gitHubTime(DateTime.add(write.at, { minutes: 1 })) }),
        );
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.deepStrictEqual(entries, [
          { details: { added: [], removed: ["ready"] }, by: null, run: null },
        ]);
      }),
      { effects: startLabels(apply) },
    ),
  );

  it.live("names the account that GitHub gives when usine can't read its own", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created));
        const write = yield* labelWriteOfRun(7, "applied");
        yield* observe(
          "issue",
          7,
          issue(created, {
            updatedAt: gitHubTime(DateTime.add(write.at, { minutes: 1 })),
            labels: labels("in progress"),
            labelEvents: { "in progress": setBy("ada", "User", write.at) },
          }),
        );
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.deepStrictEqual(entries, [
          { details: { added: ["in progress"], removed: [] }, by: "github ada", run: null },
        ]);
      }),
      {
        effects: startLabels(accept),
        identity: unknownAccount,
      },
    ),
  );

  // A personal identity's login can also be the slug of an App.
  it.live.each([
    ["User", agentChange.by, true],
    ["Bot", "github octocat", false],
  ] as const)("credits a label that the %s octocat set to %s", ([type, by, ofRun]) =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created));
        const write = yield* labelWriteOfRun(7, "applied");
        const setAt = DateTime.add(write.at, { minutes: 1 });
        yield* observe(
          "issue",
          7,
          issue(created, {
            updatedAt: gitHubTime(setAt),
            labels: labels("in progress"),
            labelEvents: { "in progress": setBy("octocat", type, setAt) },
          }),
        );
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.deepStrictEqual(entries, [
          {
            details: { added: ["in progress"], removed: [] },
            by,
            run: ofRun ? String(write.runId) : null,
          },
        ]);
      }),
      { effects: startLabels(accept), identity: testPersonalIdentity().layer },
    ),
  );

  it.live("credits the agent with labels that its loop changed and then changed back", () =>
    withEngine(
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runner = yield* EffectRunner;
        const itemKey = gitHubItemKey(repository, 7);
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created, { labels: labels("ready") }));
        const claimed = yield* engine.submit(
          Submission.make({ ...submission(7), repository, itemKey }),
        );
        assert(claimed._tag === "Claimed");
        const { runId } = claimed;
        const snapshot = yield* engine.inspect(runId).pipe(
          Effect.repeat({
            until: ({ attempts }) => attempts.length > 0,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("20 seconds"),
        );
        const attempt = snapshot.attempts[0];
        assert(attempt !== undefined);
        const run = templateRun(snapshot, attempt.id);
        const context = yield* LoopEffects.empty.context(run, "outcome", Option.none());
        const applied = yield* runner.apply([labelSwap(itemKey)], run, context, "driver");
        yield* runner.revert(applied, run, context);
        // GitHub's payload is from between the two changes.
        const setAt = yield* DateTime.now;
        yield* observe(
          "issue",
          7,
          issue(created, {
            updatedAt: gitHubTime(setAt),
            labels: labels("in progress"),
            labelEvents: { "in progress": setBy("usine-test", "Bot", setAt) },
          }),
        );
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.deepStrictEqual(entries, [
          {
            details: { added: agentChange.added, removed: agentChange.removed },
            by: agentChange.by,
            run: String(runId),
          },
        ]);
      }),
      { effects: Layer.succeed(LoopEffects)({ ...LoopEffects.empty, apply: accept }) },
    ),
  );

  const movedAt = DateTime.makeUnsafe("2026-12-24T10:00:00Z");
  const created = DateTime.subtract(movedAt, { days: 1 });
  const afterMove = (seconds: number) => DateTime.add(movedAt, { seconds });
  /** Records `ada`'s move from Backlog to Ready `seconds` after `movedAt`, before its answer. */
  const recordMove = Effect.fn("recordMove")(function* (
    login: Option.Option<string> = Option.some("usine-test"),
    seconds = 0,
  ) {
    const moves = yield* BoardMoves;
    return yield* moves.record(
      BoardMoveRecord.make({
        repository,
        itemKey: gitHubItemKey(repository, 9),
        at: afterMove(seconds),
        fromLane: "Backlog",
        toLane: "Ready",
        added: ["ready"],
        removed: ["backlog"],
        movedBy: Option.some(OperatorLogin.make("ada")),
        writer: Option.some({ type: "Bot", login }),
      }),
    );
  });
  const answerMove = Effect.fn("answerMove")(function* (
    id: BoardMoveId,
    accepted: boolean,
    seconds: number,
  ) {
    yield* (yield* BoardMoves).answer(id, { accepted, at: afterMove(seconds) });
  });
  /** Records a move that GitHub accepted a second later. */
  const acceptedMove = Effect.fn("acceptedMove")(function* (login?: Option.Option<string>) {
    const id = yield* recordMove(login);
    yield* answerMove(id, true, 1);
  });
  /** Reads the item with `names`, updated `seconds` after the move. */
  const readLabels = (
    seconds: number,
    names: ReadonlyArray<string>,
    labelEvents: Schema.JsonObject = {},
  ) =>
    observe(
      "issue",
      9,
      issue(created, {
        updatedAt: gitHubTime(afterMove(seconds)),
        labels: labels(...names),
        labelEvents,
      }),
    );
  const movedByAda = {
    type: "item.moved" as const,
    details: { fromLane: "Backlog", toLane: "Ready" },
    by: "member ada",
    at: gitHubTime(movedAt),
    run: null,
  };
  const changed = (
    by: string | null,
    added: ReadonlyArray<string>,
    removed: ReadonlyArray<string>,
    at: DateTime.Utc,
  ) => ({
    type: "labels.changed" as const,
    details: { added, removed },
    by,
    at: gitHubTime(at),
    run: null,
  });

  const readyBy = (login: string, type: "Bot" | "User", seconds: number) => ({
    ready: setBy(login, type, afterMove(seconds)),
  });

  // The setter's time against the move's. usine records a move just before it sends the labels,
  // and GitHub's clock can trail by a second or two.
  it.live.each([
    ["10 minutes after", 600, false],
    ["more than 10 minutes after", 601, true],
    ["2 seconds before", -2, false],
    ["more than 2 seconds before", -3, true],
  ] as const)("reads labels set %s a board move", ([, seconds, showsLabels]) =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        yield* readLabels(seconds, ["ready"], readyBy("usine-test", "Bot", seconds));
        const entries = yield* logged;
        const setAt = afterMove(seconds);
        assert.sameDeepMembers(entries, [
          movedByAda,
          ...(showsLabels
            ? [changed("usine usine", ["ready"], [], setAt), changed(null, [], ["backlog"], setAt)]
            : []),
        ]);
      }),
    ),
  );

  it.live("reads the time of each label of a board move by itself", () =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        yield* readLabels(601, ["ready"], readyBy("usine-test", "Bot", 0));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          movedByAda,
          changed(null, [], ["backlog"], afterMove(601)),
        ]);
      }),
    ),
  );

  const usineTest = Option.some("usine-test");
  // Another account can add the label again before usine reads the item. The move's recorded account
  // decides, then the one that usine has now, and then the type and the time.
  it.live.each([
    ["another bot", usineTest, unknownAccount, "dependabot", "Bot", 1, "github dependabot"],
    [
      "a user with the App's login",
      usineTest,
      unknownAccount,
      "usine-test",
      "User",
      1,
      "github usine-test",
    ],
    [
      "usine's new App",
      Option.some("retired-app"),
      testAppLayer,
      "usine-test",
      "Bot",
      60,
      "usine usine",
    ],
    [
      "another bot than usine's App now",
      Option.none(),
      testAppLayer,
      "dependabot",
      "Bot",
      1,
      "github dependabot",
    ],
    [
      "the user that replaced the App",
      Option.none(),
      testPersonalIdentity().layer,
      "octocat",
      "User",
      1,
      "github octocat",
    ],
    [
      "a user when usine never read its account",
      Option.none(),
      unknownAccount,
      "ada",
      "User",
      1,
      "github ada",
    ],
    [
      "a bot after the move when usine never read its account",
      Option.none(),
      unknownAccount,
      "usine-test",
      "Bot",
      4,
      "github usine-test",
    ],
  ] as const)("names %s beside a board move", ([, recorded, identity, login, type, seconds, by]) =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove(recorded);
        yield* readLabels(seconds, ["ready"], readyBy(login, type, seconds));
        const entries = yield* logged;
        assert.sameDeepMembers(entries, [
          movedByAda,
          changed(by, ["ready"], [], afterMove(seconds)),
        ]);
      }),
      { identity },
    ),
  );

  it.live.each([
    ["the move recorded", Option.some("retired-app"), "retired-app"],
    ["usine has now, when the move recorded none", Option.none(), "usine-test"],
  ] as const)(
    "logs no labels of a board move that the account that %s set",
    ([, recorded, login]) =>
      withEngine(
        Effect.gen(function* () {
          yield* readLabels(-60, ["backlog"]);
          yield* acceptedMove(recorded);
          yield* readLabels(60, ["ready"], readyBy(login, "Bot", 60));
          const entries = yield* logged;
          assert.deepStrictEqual(entries, [movedByAda]);
        }),
      ),
  );

  it.live("logs a removal of a label that somebody added again after the move removed it", () =>
    withEngine(
      Effect.gen(function* () {
        const ready = readyBy("usine-test", "Bot", 0);
        const backlog = setBy("bob", "User", afterMove(60));
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        // Bob adds the label back before usine reads the item.
        yield* readLabels(60, ["ready", "backlog"], { ...ready, backlog });
        yield* readLabels(120, ["ready"], ready);
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          movedByAda,
          changed(null, [], ["backlog"], afterMove(120)),
        ]);
      }),
    ),
  );

  it.live("logs no label of a board move that a read saw half done before GitHub's answer", () =>
    withEngine(
      Effect.gen(function* () {
        const ready = readyBy("usine-test", "Bot", 0);
        yield* readLabels(-60, ["backlog"]);
        const id = yield* recordMove();
        yield* readLabels(0, ["backlog", "ready"], ready);
        yield* answerMove(id, true, 1);
        yield* readLabels(1, ["ready"], ready);
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [movedByAda]);
      }),
    ),
  );

  it.live("logs a label that usine's account adds again after a read saw the board move", () =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        yield* readLabels(1, ["ready"], readyBy("usine-test", "Bot", 0));
        yield* readLabels(2, []);
        yield* readLabels(2, ["ready"], readyBy("usine-test", "Bot", 2));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          movedByAda,
          changed(null, [], ["ready"], afterMove(2)),
          changed("usine usine", ["ready"], [], afterMove(2)),
        ]);
      }),
    ),
  );

  it.live("logs the label of a refused board move that was gone since an accepted one", () =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        const again = yield* recordMove(usineTest, 60);
        yield* answerMove(again, false, 61);
        yield* readLabels(61, ["ready"], readyBy("usine-test", "Bot", 60));
        const entries = yield* logged;
        // The first move removed the other label, and the second one didn't.
        assert.deepStrictEqual(entries, [
          movedByAda,
          changed("usine usine", ["ready"], [], afterMove(60)),
        ]);
      }),
    ),
  );

  it.live.each([
    ["accepts the first and refuses the second", [true, false], false],
    ["refuses the first and accepts the second", [false, true], false],
    ["refuses both", [false, false], true],
  ] as const)("waits for both of two board moves at once when GitHub %s", ([, answers, shown]) =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        const first = yield* recordMove();
        const second = yield* recordMove(usineTest, 1);
        yield* readLabels(1, ["ready"], readyBy("usine-test", "Bot", 0));
        const waiting = yield* logged;
        assert.deepStrictEqual(waiting, []);
        yield* answerMove(first, answers[0], 2);
        yield* answerMove(second, answers[1], 3);
        const entries = yield* logged;
        assert.sameDeepMembers(
          entries,
          shown
            ? [
                changed("usine usine", ["ready"], [], movedAt),
                changed(null, [], ["backlog"], afterMove(1)),
              ]
            : [{ ...movedByAda, at: gitHubTime(answers[0] ? movedAt : afterMove(1)) }],
        );
      }),
    ),
  );

  it.live("credits the agent with a removal that a refused board move also asked for", () =>
    withEngine(
      Effect.gen(function* () {
        const moves = yield* BoardMoves;
        const itemKey = gitHubItemKey(repository, 7);
        const now = yield* DateTime.now;
        const since = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(since, { labels: labels("ready") }));
        const write = yield* labelWriteOfRun(7, "applied");
        const at = DateTime.add(write.at, { seconds: 1 });
        const id = yield* moves.record(
          BoardMoveRecord.make({
            repository,
            itemKey,
            at,
            fromLane: "Ready",
            toLane: "Done",
            added: ["done"],
            removed: ["ready"],
            writer: Option.some({ type: "Bot", login: usineTest }),
          }),
        );
        const updatedAt = gitHubTime(DateTime.add(at, { minutes: 1 }));
        yield* observe("issue", 7, issue(since, { updatedAt }));
        const waiting = yield* logged;
        assert.deepStrictEqual(waiting, []);
        yield* moves.answer(id, { accepted: false, at });
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.deepStrictEqual(entries, [
          {
            details: { added: [], removed: ["ready"] },
            by: agentChange.by,
            run: String(write.runId),
          },
        ]);
      }),
      { effects: startLabels(accept) },
    ),
  );

  it.live("logs the labels of a board move that usine stopped during, when it starts again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-item-activity-",
      });
      yield* Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* recordMove();
        yield* readLabels(1, ["ready", "backlog"], readyBy("usine-test", "Bot", 0));
      }).pipe(Effect.provide(engineIn(folder)));
      yield* Effect.gen(function* () {
        yield* readLabels(5, ["ready"], readyBy("usine-test", "Bot", 0));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          changed("usine usine", ["ready"], [], movedAt),
          changed(null, [], ["backlog"], afterMove(5)),
        ]);
      }).pipe(Effect.provide(engineIn(folder)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("logs a pull request's reviews once, then its close, reopening, and merge", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        const at = (minutes: number) => gitHubTime(DateTime.subtract(now, { minutes }));
        const review = (state: string, minutes: number) => ({
          author: { login: "reviewer" },
          state,
          submittedAt: at(minutes),
          body: "",
          commit: null,
        });
        const reviews = (...nodes: ReadonlyArray<ReturnType<typeof review>>) => ({
          reviews: { totalCount: nodes.length, nodes },
        });
        yield* observe("pr", 8, pullRequest(created, reviews(review("APPROVED", 60))));
        const reviewed = reviews(
          // An older review can enter the last ones that the payload has.
          review("CHANGES_REQUESTED", 90),
          review("DISMISSED", 60),
          review("COMMENTED", 50),
          review("CHANGES_REQUESTED", 40),
        );
        yield* observe("pr", 8, pullRequest(created, reviewed));
        for (const fields of [
          { state: "CLOSED", updatedAt: at(30) },
          { state: "OPEN", updatedAt: at(20) },
          { state: "MERGED", merged: true, updatedAt: at(5), mergedAt: at(10) },
        ])
          yield* observe("pr", 8, pullRequest(created, { ...reviewed, ...fields }));
        const entry = (type: ActivityType, minutes: number, by: string | null, details = {}) => ({
          type,
          details,
          by,
          at: at(minutes),
          run: null,
        });
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          entry("item.reviewed", 40, "github reviewer", { state: "changes-requested" }),
          entry("item.closed", 30, null),
          entry("item.reopened", 20, null),
          entry("item.merged", 10, null),
        ]);
      }),
    ),
  );

  it.live.each(["MERGED", "CLOSED"])(
    "logs a merge in the state %s whose time GitHub leaves out, and no close",
    (state) =>
      withEngine(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const created = DateTime.subtract(now, { days: 1 });
          const updatedAt = gitHubTime(now);
          yield* observe("pr", 10, pullRequest(created));
          yield* observe(
            "pr",
            10,
            pullRequest(created, { state, merged: true, mergedAt: null, updatedAt }),
          );
          const entries = yield* logged;
          assert.deepStrictEqual(entries, [
            { type: "item.merged", details: {}, by: null, at: updatedAt, run: null },
          ]);
        }),
      ),
  );

  // GitHub names an App by its slug, and the payload doesn't tell an App's review from a user's.
  it.live("names an opener and a reviewer by the login that GitHub gives", () =>
    withEngine(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const author = { login: "usine-test" };
        const review = {
          author,
          state: "APPROVED",
          submittedAt: gitHubTime(now),
          body: "",
          commit: null,
        };
        yield* observe("pr", 11, pullRequest(now, { author }));
        yield* observe(
          "pr",
          11,
          pullRequest(now, { author, reviews: { totalCount: 1, nodes: [review] } }),
        );
        const entries = (yield* logged).map(({ type, by }) => [type, by]);
        assert.deepStrictEqual(entries, [
          ["item.opened", "github usine-test"],
          ["item.reviewed", "github usine-test"],
        ]);
      }),
    ),
  );
});

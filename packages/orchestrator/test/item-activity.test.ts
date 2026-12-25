// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActivitySequence, type ActivityType } from "@usine/core/activity";
import { BoundEffect, EffectRefusedError, GITHUB_LABELS } from "@usine/core/effect";
import { InstanceDirectory } from "@usine/core/instance";
import { type ItemKey, rawItemRef } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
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
  type TemplateRun,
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

const labelEffect = (
  itemKey: ItemKey,
  args: { readonly add: ReadonlyArray<string>; readonly remove: ReadonlyArray<string> },
): PreparedEffect => ({
  bound: BoundEffect.make({
    effect: GITHUB_LABELS,
    args,
    target: Option.some(rawItemRef(itemKey)),
  }),
  idempotent: true,
  refusal: Option.none(),
});

/** Swaps `ready` for `In Progress` on the item. */
const labelSwap = (itemKey: ItemKey) =>
  labelEffect(itemKey, { add: ["In Progress"], remove: ["ready"] });

/** Loops that make the change, by default the swap, when a run starts, and send it with `apply`. */
const startLabels = (
  apply: LoopEffects["Service"]["apply"],
  change: (run: TemplateRun) => PreparedEffect = ({ itemKey }) => labelSwap(itemKey),
) =>
  Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    declared: (run, { moment }) => Effect.succeedSome(moment === "start" ? [change(run)] : []),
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

/** Runs `test` on a new engine whose log reads GitHub payloads, by default as the App `usine-test`. */
const withEngine = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<ReturnType<typeof engineLayer>>>,
  { identity = testAppLayer, effects = LoopEffects.none }: Fixture = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-item-activity-",
    });
    const engine = engineLayer(InstanceDirectory.make(folder)).pipe(
      Layer.provide([catalogPools, endlessExecutor, alwaysHoldsLayer, effects]),
      Layer.provide(gitHubItemActivityLayer.pipe(Layer.provide(identity))),
    );
    return yield* test.pipe(Effect.provide(engine));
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

  // One entry for the agent would give the labels of both runs to the first run.
  it.live("logs an entry for each run when two runs of one agent change labels in one read", () =>
    withEngine(
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const effects = yield* EffectApplications;
        const itemKey = gitHubItemKey(repository, 7);
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(created));
        const start = Effect.fn("start")(function* (event: number, loop: string) {
          const claimed = yield* engine.submit(
            Submission.make({
              ...submission(event),
              repository,
              itemKey,
              loop: LoopName.make(loop),
              itemMode: Option.some("shared"),
            }),
          );
          assert(claimed._tag === "Claimed");
          return String(claimed.runId);
        });
        const readyRun = yield* start(1, "ready");
        const docsRun = yield* start(2, "docs");
        const writes = yield* effects.onItem(itemKey, DateTime.makeUnsafe(0)).pipe(
          Effect.repeat({
            until: (sent) => sent.filter(({ state }) => state === "applied").length === 2,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("20 seconds"),
        );
        const setAt = writes.reduce((latest, { at }) => DateTime.max(latest, at), now);
        const byUsine = setBy("usine-test", "Bot", setAt);
        yield* observe(
          "issue",
          7,
          issue(created, {
            updatedAt: gitHubTime(setAt),
            labels: labels("ready", "docs"),
            labelEvents: { ready: byUsine, docs: byUsine },
          }),
        );
        const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
        assert.sameDeepMembers(entries, [
          { details: { added: ["ready"], removed: [] }, by: agentChange.by, run: readyRun },
          { details: { added: ["docs"], removed: [] }, by: agentChange.by, run: docsRun },
        ]);
      }),
      {
        // Each loop adds the label of its own name.
        effects: startLabels(accept, ({ itemKey, loop }) =>
          labelEffect(itemKey, { add: [loop], remove: [] }),
        ),
      },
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

  // usine records a move just before it sends the labels, and GitHub's clock can trail by a second
  // or two. A move without an answer has one minute.
  it.live.each([
    ["2 seconds before a board move", 1, -2, true],
    ["more than 2 seconds before a board move", 1, -3, false],
    ["2 seconds after the answer to a board move", 1, 3, true],
    ["more than 2 seconds after the answer to a board move", 1, 4, false],
    ["62 seconds after a board move without an answer", null, 62, true],
    ["more than 62 seconds after a board move without an answer", null, 63, false],
    ["10 minutes after a board move that took longer", 700, 600, true],
  ] as const)("finds who set labels %s", ([, answeredAfter, seconds, byMember]) =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        const id = yield* recordMove();
        if (answeredAfter !== null) yield* answerMove(id, true, answeredAfter);
        yield* readLabels(seconds, ["ready"], readyBy("usine-test", "Bot", seconds));
        const entries = yield* logged;
        const setAt = afterMove(seconds);
        assert.sameDeepMembers(entries, [
          ...(answeredAfter === null ? [] : [movedByAda]),
          ...(byMember
            ? [changed("member ada", ["ready"], ["backlog"], setAt)]
            : [
                changed("usine usine", ["ready"], [], setAt),
                changed(null, [], ["backlog"], setAt),
              ]),
        ]);
      }),
    ),
  );

  it.live("reads the time of each label of a board move by itself", () =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        const id = yield* recordMove();
        yield* answerMove(id, true, 700);
        // The label was removed more than 10 minutes after the move.
        yield* readLabels(601, ["ready"], readyBy("usine-test", "Bot", 0));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          movedByAda,
          changed("member ada", ["ready"], [], movedAt),
          changed(null, [], ["backlog"], afterMove(601)),
        ]);
      }),
    ),
  );

  // Another account can add the label again while usine sends the move. The move's recorded account
  // decides, then the one that usine has now, and then the type.
  it.live.each([
    [
      "another bot",
      Option.some("usine-test"),
      unknownAccount,
      "dependabot",
      "Bot",
      "github dependabot",
    ],
    [
      "a user with the App's login",
      Option.some("usine-test"),
      unknownAccount,
      "usine-test",
      "User",
      "github usine-test",
    ],
    [
      "usine's new App",
      Option.some("retired-app"),
      testAppLayer,
      "usine-test",
      "Bot",
      "usine usine",
    ],
    [
      "another bot than usine's App now",
      Option.none(),
      testAppLayer,
      "dependabot",
      "Bot",
      "github dependabot",
    ],
    [
      "the user that replaced the App",
      Option.none(),
      testPersonalIdentity().layer,
      "octocat",
      "User",
      "github octocat",
    ],
    [
      "a user when usine never read its account",
      Option.none(),
      unknownAccount,
      "ada",
      "User",
      "github ada",
    ],
  ] as const)("names %s beside a board move", ([, recorded, identity, login, type, by]) =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove(recorded);
        yield* readLabels(1, ["ready"], readyBy(login, type, 1));
        const entries = yield* logged;
        assert.sameDeepMembers(entries, [
          movedByAda,
          changed(by, ["ready"], [], afterMove(1)),
          changed("member ada", [], ["backlog"], afterMove(1)),
        ]);
      }),
      { identity },
    ),
  );

  it.live.each([
    ["the move recorded", Option.some("retired-app"), "retired-app"],
    ["usine has now, when the move recorded none", Option.none(), "usine-test"],
  ] as const)(
    "credits the member with labels of a board move that the account that %s set",
    ([, recorded, login]) =>
      withEngine(
        Effect.gen(function* () {
          yield* readLabels(-60, ["backlog"]);
          yield* acceptedMove(recorded);
          yield* readLabels(1, ["ready"], readyBy(login, "Bot", 1));
          const entries = yield* logged;
          assert.deepStrictEqual(entries, [
            movedByAda,
            changed("member ada", ["ready"], ["backlog"], afterMove(1)),
          ]);
        }),
      ),
  );

  it.live("doesn't credit a board move with removing a label that somebody added after it", () =>
    withEngine(
      Effect.gen(function* () {
        const ready = readyBy("usine-test", "Bot", 0);
        const backlog = setBy("bob", "User", afterMove(4));
        yield* readLabels(-60, ["backlog"]);
        const id = yield* recordMove();
        // Bob adds the label back, and removes it, before GitHub's answer reaches usine.
        yield* readLabels(4, ["ready", "backlog"], { ...ready, backlog });
        yield* readLabels(5, ["ready"], ready);
        yield* answerMove(id, true, 6);
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          changed("member ada", ["ready"], [], movedAt),
          changed(null, [], ["backlog"], afterMove(5)),
          movedByAda,
        ]);
      }),
    ),
  );

  it.live("logs the labels that one read sees in one entry for each actor", () =>
    withEngine(
      Effect.gen(function* () {
        const byUsine = setBy("usine-test", "Bot", afterMove(1));
        yield* readLabels(-60, ["backlog"]);
        const id = yield* recordMove();
        yield* readLabels(1, ["ready", "docs", "chore"], {
          ready: byUsine,
          docs: byUsine,
          chore: byUsine,
        });
        yield* answerMove(id, false, 2);
        const entries = yield* logged;
        assert.sameDeepMembers(entries, [
          changed("member ada", ["ready"], ["backlog"], afterMove(1)),
          changed("usine usine", ["docs", "chore"], [], afterMove(1)),
        ]);
      }),
    ),
  );

  it.live("credits usine with a label that its account adds a minute after a repeated move", () =>
    withEngine(
      Effect.gen(function* () {
        yield* readLabels(-60, ["backlog"]);
        yield* acceptedMove();
        yield* acceptedMove();
        yield* readLabels(1, ["ready"], readyBy("usine-test", "Bot", 0));
        yield* readLabels(10, []);
        yield* readLabels(60, ["ready"], readyBy("usine-test", "Bot", 60));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          movedByAda,
          movedByAda,
          changed("member ada", ["ready"], ["backlog"], afterMove(1)),
          changed(null, [], ["ready"], afterMove(10)),
          changed("usine usine", ["ready"], [], afterMove(60)),
        ]);
      }),
    ),
  );

  it.live("credits the member, not the agent, with a removal that the later board move made", () =>
    withEngine(
      Effect.gen(function* () {
        const moves = yield* BoardMoves;
        const now = yield* DateTime.now;
        const since = DateTime.subtract(now, { days: 1 });
        yield* observe("issue", 7, issue(since, { labels: labels("ready") }));
        const write = yield* labelWriteOfRun(7, "applied");
        const at = DateTime.add(write.at, { seconds: 1 });
        yield* moves.record(
          BoardMoveRecord.make({
            repository,
            itemKey: gitHubItemKey(repository, 7),
            at,
            fromLane: "Ready",
            toLane: "Done",
            added: ["done"],
            removed: ["ready"],
            movedBy: Option.some(OperatorLogin.make("ada")),
            writer: Option.some({ type: "Bot", login: Option.some("usine-test") }),
          }),
        );
        yield* observe("issue", 7, issue(since, { updatedAt: gitHubTime(at) }));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [changed("member ada", [], ["ready"], at)]);
      }),
      { effects: startLabels(accept) },
    ),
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

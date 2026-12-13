import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { CheckRunId, CheckRunName, type CheckRunState } from "@usine/core/check-run";
import { ItemKey } from "@usine/core/item";
import { gitHubItemKey, GitHubItemNumber } from "@usine/github/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { StepName } from "@usine/core/step";
import {
  StepOutput,
  StepOutputName,
  StepOutputSha256,
  StepOutputType,
} from "@usine/core/step/output";
import { RunCheckRun, RunCheckRuns, RunCheckTarget } from "@usine/engine/run-checks";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { memoryStepOutputLayer } from "@usine/engine/step-outputs/memory";
import type { CheckRunReport } from "@usine/github/check-writer";
import { GitHubCheckWriter } from "@usine/github/check-writer";
import { AppSlug, GitHubApp, Installation, InstallationId } from "@usine/github/github-app";
import { Deferred, Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { checkRunAttentionFor } from "../src/operator/check-runs.ts";
import { ReadyOverview } from "@usine/api/overview";
import { WebUiUrl, RunChecks, taskPageUrl } from "../src/run-checks.ts";
import { testAppLayer, testPersonalIdentity, withAppIdentity } from "./support/github-app.ts";
import { GitHubIdentity } from "@usine/github/identity";

const repository = RepositoryName.make("acme/widgets");
const head = CommitSha.make("a".repeat(40));
const loop = LoopName.make("widgets/walkthrough");
const check = CheckRunName.make("usine/walkthrough");
const itemKey = ItemKey.make(`["github","acme/widgets",815]`);

interface Posted {
  readonly operation: "create" | "update";
  readonly head?: CommitSha;
  readonly name?: CheckRunName;
  readonly checkRunId?: CheckRunId;
  readonly state: CheckRunState;
  readonly detailsUrl: string | undefined;
}

/**
 * A store of Run targets and check run records, whose sweep lists the Runs in `unsettled`. `get`
 * suspends before it answers, as a SQL read does, so that two reconciles of one Run that run
 * concurrently would both read no record.
 */
const recordsLayer = (
  targets: Map<RunId, RunCheckTarget>,
  records: Map<RunId, RunCheckRun>,
  unsettled: Set<RunId>,
) =>
  Layer.succeed(RunCheckRuns)({
    target: (runId) => Effect.succeed(Option.fromUndefinedOr(targets.get(runId))),
    unsettled: Effect.sync(() => [...unsettled]),
    get: (runId) =>
      Effect.yieldNow.pipe(
        Effect.andThen(Effect.sync(() => Option.fromUndefinedOr(records.get(runId)))),
      ),
    save: (record) => Effect.sync(() => void records.set(record.runId, record)),
  });

/**
 * A check writer whose `create` waits for `answer` before it posts, as the HTTP call does. By
 * default it suspends for one turn.
 */
const writerLayer = (posted: Array<Posted>, answer: Effect.Effect<void>) =>
  Layer.succeed(GitHubCheckWriter)({
    create: (_repository, head, name, report: CheckRunReport) =>
      answer.pipe(
        Effect.andThen(
          Effect.sync(() => {
            posted.push({
              operation: "create",
              head,
              name,
              state: report.state,
              detailsUrl: Option.getOrUndefined(report.detailsUrl)?.href,
            });
            return CheckRunId.make(posted.length);
          }),
        ),
      ),
    update: (_repository, checkRunId, report) =>
      Effect.sync(() => {
        posted.push({
          operation: "update",
          checkRunId,
          state: report.state,
          detailsUrl: Option.getOrUndefined(report.detailsUrl)?.href,
        });
      }),
  });

const withheldAppLayer = withAppIdentity(
  Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const app = yield* GitHubApp;
      return GitHubApp.of({
        ...app,
        installation: Effect.succeed(
          Installation.make({
            id: InstallationId.make(1),
            accountLogin: "acme",
            appSlug: AppSlug.make("usine-test"),
            workflows: "granted",
            statuses: "granted",
            checks: "withheld",
          }),
        ),
      });
    }),
  ).pipe(Layer.provide(testAppLayer)),
);

const target = (runId: RunId, state: RunState.RunState, runLoop = loop) =>
  RunCheckTarget.make({
    runId,
    loop: runLoop,
    state,
    repository,
    itemKey,
    check: Option.some(check),
    head: Option.some(head),
  });

const harness = (
  app: Layer.Layer<GitHubIdentity> = testAppLayer,
  createAnswers: Effect.Effect<void> = Effect.yieldNow,
) => {
  const targets = new Map<RunId, RunCheckTarget>();
  const records = new Map<RunId, RunCheckRun>();
  const unsettled = new Set<RunId>();
  const posted: Array<Posted> = [];
  const layer = RunChecks.layer.pipe(
    Layer.provideMerge(memoryStepOutputLayer(() => Effect.succeed(true))),
    Layer.provideMerge(changeBusLayer),
    Layer.provide(recordsLayer(targets, records, unsettled)),
    Layer.provide(writerLayer(posted, createAnswers)),
    Layer.provide(app),
  );
  return { targets, records, unsettled, posted, layer };
};

/** Lets the reconciler's fibers run until `posted` holds `count` posts. */
const awaitPosts = (posted: ReadonlyArray<Posted>, count: number) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 1000 && posted.length < count; turn++) yield* Effect.yieldNow;
    assert.isAtLeast(posted.length, count, "the reconciler posted too few check runs");
  });

/** Lets the reconciler's fibers run, so that a post that shouldn't happen has the turns to. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 1000; turn++) yield* Effect.yieldNow;
});

/** Publishes a change of the Run `runId`, as a committed write of the Run does. */
const publishRunChange = (runId: RunId) =>
  Effect.gen(function* () {
    const bus = yield* ChangeBus;
    yield* bus.publish([{ audience: { _tag: "Readers" }, target: { kind: "run", id: runId } }]);
  });

const storeOutput = (runId: RunId, commit: CommitSha) =>
  Effect.gen(function* () {
    const outputs = yield* StepOutputStore;
    yield* outputs.write(
      StepOutputContext.make({
        attemptId: AttemptId.make(`${runId}-1`),
        runId,
        stepName: StepName.make("run"),
        repository,
        itemKey: gitHubItemKey(repository, 815),
      }),
      [
        StepOutput.make({
          name: StepOutputName.make("walkthrough"),
          type: StepOutputType.make("balade.walkthrough"),
          commit: Option.some(commit),
          size: 2,
          sha256: StepOutputSha256.make("0".repeat(64)),
          content: {},
        }),
      ],
    );
  });

describe("run check runs", () => {
  it.effect("posts the check run of each Run that the change bus reports, once per state", () => {
    // GitHub answers no create until every change is queued, so a reconcile of each change that
    // ran beside the first would also read no check run and create a second one.
    const answer = Deferred.makeUnsafe<void>();
    const { targets, records, posted, layer } = harness(testAppLayer, Deferred.await(answer));
    const runId = RunId.make("changed");
    const later = RunId.make("later");
    return Effect.gen(function* () {
      yield* RunChecks;
      targets.set(runId, target(runId, RunState.Running.make()));
      targets.set(later, target(later, RunState.Running.make()));
      yield* publishRunChange(runId);
      yield* publishRunChange(runId);
      // One fiber reconciles changes in order, so the later Run's post follows both changes.
      yield* publishRunChange(later);
      yield* settle;
      assert.deepStrictEqual(posted, []);
      yield* Deferred.succeed(answer, undefined);
      yield* awaitPosts(posted, 2);
      yield* settle;

      assert.deepStrictEqual(
        posted.map(({ operation, state }) => ({ operation, state })),
        [
          { operation: "create", state: "in_progress" },
          { operation: "create", state: "in_progress" },
        ],
      );
      assert.strictEqual(records.get(runId)?.checkRunId, CheckRunId.make(1));
      assert.strictEqual(records.get(later)?.checkRunId, CheckRunId.make(2));
    }).pipe(Effect.provide(layer));
  });

  it.effect("sweeps the Runs with an unsettled check run at start and every five minutes", () => {
    const { targets, unsettled, posted, layer } = harness();
    const first = RunId.make("unsettled-at-start");
    const missed = RunId.make("missed");
    targets.set(first, target(first, RunState.Running.make()));
    unsettled.add(first);
    return Effect.gen(function* () {
      yield* RunChecks;
      yield* awaitPosts(posted, 1);
      targets.set(missed, target(missed, RunState.Running.make()));
      unsettled.add(missed);
      yield* TestClock.adjust("4 minutes");
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow;
      assert.strictEqual(posted.length, 1);

      yield* TestClock.adjust("1 minute");
      yield* awaitPosts(posted, 2);
      assert.deepStrictEqual(
        posted.map(({ operation, state }) => ({ operation, state })),
        [
          { operation: "create", state: "in_progress" },
          { operation: "create", state: "in_progress" },
        ],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("posts one check run on the pinned head and updates it as the Run changes", () => {
    const { targets, records, posted, layer } = harness();
    const runId = RunId.make("walkthrough-run");
    return Effect.gen(function* () {
      const checks = yield* RunChecks;

      targets.set(runId, target(runId, RunState.Queued.make()));
      yield* checks.reconcile(runId);
      assert.deepStrictEqual(posted, []);

      targets.set(runId, target(runId, RunState.Running.make()));
      yield* checks.reconcile(runId);
      yield* checks.reconcile(runId);

      targets.set(runId, target(runId, RunState.Failed.make({})));
      yield* checks.reconcile(runId);

      // An operator retry runs the Run again, and its Attempt stores the output.
      targets.set(runId, target(runId, RunState.Running.make()));
      yield* checks.reconcile(runId);
      yield* storeOutput(runId, head);
      targets.set(runId, target(runId, RunState.Succeeded.make()));
      yield* checks.reconcile(runId);

      const details =
        "https://usine.example/projects/widgets/tasks/815?repository=acme%2Fwidgets&tab=walkthrough";
      assert.deepStrictEqual(posted, [
        { operation: "create", head, name: check, state: "in_progress", detailsUrl: details },
        {
          operation: "update",
          checkRunId: CheckRunId.make(1),
          state: "failure",
          detailsUrl: details,
        },
        {
          operation: "update",
          checkRunId: CheckRunId.make(1),
          state: "in_progress",
          detailsUrl: details,
        },
        {
          operation: "update",
          checkRunId: CheckRunId.make(1),
          state: "success",
          detailsUrl: details,
        },
      ]);
      assert.strictEqual(records.get(runId)?.state, "success");
      assert.strictEqual(records.get(runId)?.head, head);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(WebUiUrl, Option.some(new URL("https://usine.example"))),
    );
  });

  it.effect(
    "succeeds only with an output of the Loop for the head, from this Run or an earlier one",
    () => {
      const { targets, posted, layer } = harness();
      return Effect.gen(function* () {
        const checks = yield* RunChecks;
        const earlier = RunId.make("earlier");
        const otherLoop = RunId.make("other-loop");
        const otherHead = RunId.make("other-head");
        targets.set(earlier, target(earlier, RunState.Succeeded.make()));
        targets.set(
          otherLoop,
          target(otherLoop, RunState.Succeeded.make(), LoopName.make("widgets/review")),
        );
        targets.set(otherHead, target(otherHead, RunState.Succeeded.make()));
        yield* storeOutput(otherLoop, head);
        yield* storeOutput(otherHead, CommitSha.make("b".repeat(40)));

        const stopped = RunId.make("stopped");
        targets.set(stopped, target(stopped, RunState.Succeeded.make()));
        yield* checks.reconcile(stopped);
        yield* storeOutput(earlier, head);
        const again = RunId.make("again");
        targets.set(again, target(again, RunState.Succeeded.make()));
        yield* checks.reconcile(again);

        assert.deepStrictEqual(
          posted.map(({ operation, state }) => ({ operation, state })),
          [
            { operation: "create", state: "failure" },
            { operation: "create", state: "success" },
          ],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "cancels a posted check run, and posts none for a Run canceled before it started",
    () => {
      const { targets, posted, layer } = harness();
      return Effect.gen(function* () {
        const checks = yield* RunChecks;
        const started = RunId.make("started");
        targets.set(started, target(started, RunState.Running.make()));
        yield* checks.reconcile(started);
        const canceled = RunState.Canceled.make({ reason: RunState.OperatorCanceled.make({}) });
        targets.set(started, target(started, canceled));
        yield* checks.reconcile(started);

        const unstarted = RunId.make("unstarted");
        targets.set(unstarted, target(unstarted, canceled));
        yield* checks.reconcile(unstarted);

        assert.deepStrictEqual(
          posted.map(({ operation, state, detailsUrl }) => ({ operation, state, detailsUrl })),
          [
            { operation: "create", state: "in_progress", detailsUrl: undefined },
            { operation: "update", state: "cancelled", detailsUrl: undefined },
          ],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("posts nothing and fails nothing when the installation withholds checks: write", () => {
    const { targets, records, posted, layer } = harness(withheldAppLayer);
    const runId = RunId.make("withheld");
    return Effect.gen(function* () {
      const checks = yield* RunChecks;
      targets.set(runId, target(runId, RunState.Running.make()));
      yield* checks.reconcile(runId);
      targets.set(runId, target(runId, RunState.Succeeded.make()));
      yield* checks.reconcile(runId);
      assert.deepStrictEqual(posted, []);
      assert.strictEqual(records.size, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("posts nothing for a Run without a check run name or a pull request head", () => {
    const { targets, posted, layer } = harness();
    return Effect.gen(function* () {
      const checks = yield* RunChecks;
      const unnamed = RunId.make("unnamed");
      targets.set(
        unnamed,
        RunCheckTarget.make({ ...target(unnamed, RunState.Running.make()), check: Option.none() }),
      );
      const headless = RunId.make("headless");
      targets.set(
        headless,
        RunCheckTarget.make({ ...target(headless, RunState.Running.make()), head: Option.none() }),
      );
      yield* checks.reconcile(unnamed);
      yield* checks.reconcile(headless);
      yield* checks.reconcile(RunId.make("missing"));
      assert.deepStrictEqual(posted, []);
    }).pipe(Effect.provide(layer));
  });

  it("links an unqualified Loop's check run to the project derived from its repository", () => {
    const url = taskPageUrl(
      new URL("http://127.0.0.1:4100"),
      LoopName.make("walkthrough"),
      RepositoryName.make("Acme/Widgets.js"),
      GitHubItemNumber.make(7),
    );
    assert.strictEqual(
      url.href,
      "http://127.0.0.1:4100/projects/acme-widgets-js/tasks/7?repository=Acme%2FWidgets.js&tab=walkthrough",
    );
  });

  it.effect(
    "asks for attention for each Loop with a check run while usine can't post check runs, and says why",
    () =>
      Effect.gen(function* () {
        const overview = ReadyOverview.make({
          projects: [],
          loops: [],
          needsYou: [],
          webPages: "all",
        });
        const loops = [
          { name: loop, check: Option.some(check) },
          { name: LoopName.make("widgets/review"), check: Option.none() },
        ];
        const acknowledgements = { list: Effect.succeed([]) };
        const withheld = yield* Effect.provide(Effect.service(GitHubIdentity), withheldAppLayer);
        const granted = yield* Effect.provide(Effect.service(GitHubIdentity), testAppLayer);
        const personal = yield* Effect.provide(
          Effect.service(GitHubIdentity),
          testPersonalIdentity().layer,
        );
        const reasons = (view: ReadyOverview) =>
          view.needsYou.map((need) =>
            need._tag === "CheckRunsWithheldNeed"
              ? [need.loop, need.check, need.reason, need.login]
              : [need._tag],
          );

        const asked = yield* checkRunAttentionFor(Option.some(withheld), acknowledgements)(
          overview,
          loops,
        );
        assert.deepStrictEqual(reasons(asked), [[loop, check, "withheld", "usine-test[bot]"]]);
        // GitHub lets only Apps create check runs.
        const asPersonal = yield* checkRunAttentionFor(Option.some(personal), acknowledgements)(
          overview,
          loops,
        );
        assert.deepStrictEqual(reasons(asPersonal), [
          [loop, check, "personal-identity", "octocat"],
        ]);
        const clear = yield* checkRunAttentionFor(Option.some(granted), acknowledgements)(
          overview,
          loops,
        );
        assert.deepStrictEqual(clear.needsYou, []);
        const setup = yield* checkRunAttentionFor(Option.none(), acknowledgements)(overview, loops);
        assert.deepStrictEqual(setup.needsYou, []);
      }),
  );

  it.effect("posts nothing and fails nothing with a personal identity", () => {
    const { targets, records, posted, layer } = harness(testPersonalIdentity().layer);
    const runId = RunId.make("personal");
    return Effect.gen(function* () {
      const checks = yield* RunChecks;
      targets.set(runId, target(runId, RunState.Running.make()));
      yield* checks.reconcile(runId);
      targets.set(runId, target(runId, RunState.Succeeded.make()));
      yield* checks.reconcile(runId);
      assert.deepStrictEqual(posted, []);
      assert.strictEqual(records.size, 0);
    }).pipe(Effect.provide(layer));
  });
});

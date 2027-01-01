// @module-tag git
// @module-tag timing
import { FactoryDepth } from "@usine/core/factory-event";
import { Selector } from "@usine/config/selector";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, LoopLabels, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { Source } from "@usine/core/expression";
import { ItemKey } from "@usine/core/item";
import { CycleBudgetReset } from "@usine/engine/cycle-budget";
import { LoopLabelChange, type LoopName, LoopName as LoopNameSchema } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { Claimed, type Submission } from "@usine/engine/engine";
import { ItemProjection } from "@usine/engine/item-projection";
import { GitHubLabelName } from "@usine/core/label";

import { GitHubItemWriter } from "@usine/github/item-writer";
import { CodeHost } from "@usine/executor";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { testLoopEffects } from "./support/loop-labels.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import {
  LIVE_TEST_TIMEOUT,
  withLocalEngine,
  waitFor,
  workerCredential,
  TOKEN,
} from "./local-worker/support.ts";
import { DateTime, Effect, Option, Schema, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { sourceFailureNeeds } from "../src/operator/source-failures.ts";
import { observedGitHubItem } from "./support/observations.ts";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { issueStream, pullRequestStream } from "@usine/plugin-github";
import { schedulePlugin, scheduleStream } from "@usine/plugin-schedule";
import {
  evaluationFailureKey,
  type IntakeInstance,
  observationDedupKey,
  subscribedLoop,
  type SourceIntake,
  TriggerIntakes,
} from "../src/plugins/intake/intake.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { lastHintAt, SourceStatus } from "../src/plugins/source/status.ts";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubHandlers, intakeTestLayer, unusedRunEngine } from "./support/intake.ts";
import { emptyCycleBudgets } from "./support/polling.ts";

const repository = RepositoryName.make("BasaltBytes/Usine");
const schedulePluginName = schedulePlugin.name;
/** The schedule source reads no labels and adds nothing to an approval. */
const scheduleHandlers = {
  describe: () => Option.none(),
  factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
  labels: Option.none(),
  approval: Option.none(),
};
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement the issue."),
});

const issueLoop = (name: string, condition: string) =>
  LoopFile.make({
    name: LoopNameSchema.make(name),
    trigger: Trigger.make({ on: issueStream.name, if: Source.make(condition) }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: agent.name,
    body: PromptTemplate.make("Implement issue {{ item.number }}."),
  });

const subscriptions = (
  loops: ReadonlyArray<LoopFile>,
  paused: ReadonlyArray<LoopName> = [],
): Effect.Effect<IntakeInstance, Schema.SchemaError> =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: repository }],
    });
    return {
      instance: LoadedInstance.make({
        config,
        agents: [agent],
        invalidAgents: [],
        loops,
        quarantinedLoops: [],
        warnings: [],
      }),
      paused: new Set(paused),
    };
  });

const issuePayload = (number: number, milestone: string | null): Schema.JsonObject => ({
  number,
  title: "An issue",
  state: "OPEN",
  updatedAt: "2026-12-01T10:00:00Z",
  milestone: milestone === null ? null : { title: milestone },
  labels: { totalCount: 0, nodes: [] },
  labelEvents: {},
});

/** Returns the GitHub observation of issue `number` in its state with `milestone`. */
const observedIssue = (number: number, milestone: string | null, generation = 0) =>
  observedGitHubItem(
    repository,
    {
      stream: issueStream.name,
      item: gitHubItemKey(repository, number),
      number,
      contentHash: (milestone ?? "none").padEnd(64, "0"),
      payload: issuePayload(number, milestone),
    },
    CycleGeneration.make(generation),
  );

/** A run engine that claims every submission and records it. */
const claimingRuns = () => {
  const submitted: Array<Submission> = [];
  const runs = unusedRunEngine({
    submit: (submission) =>
      Effect.sync(() => {
        submitted.push(submission);
        return Claimed.make({
          eventId: submission.event.id,
          runId: RunId.make(`run-${submitted.length}`),
        });
      }),
  });
  return { submitted, runs };
};

const currentFailures = SourceFailures.use(({ current }) => current);
const currentNeeds = currentFailures.pipe(Effect.map(sourceFailureNeeds));

/** Returns the GitHub source's intake, routing to `loops` of which `paused` are paused. */
const gitHubIntake = (loops: ReadonlyArray<LoopFile>, paused: ReadonlyArray<LoopName> = []) =>
  Effect.gen(function* () {
    const intakes = yield* TriggerIntakes;
    const current = yield* subscriptions(loops, paused);
    const subscribed = yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, current);
    return intakes.make(gitHubPluginName, gitHubHandlers("app"), subscribed);
  });

/** Hands issue `number` in its state with `milestone` to `intake`. */
const observeIssue = (
  intake: SourceIntake,
  number: number,
  milestone: string | null,
  generation = 0,
) => observedIssue(number, milestone, generation).pipe(Effect.flatMap(intake.observe));

/** Clears the GitHub source's failures of the loops that `loops` and `paused` no longer run. */
const reconcileWith = (loops: ReadonlyArray<LoopFile>, paused: ReadonlyArray<LoopName> = []) =>
  Effect.gen(function* () {
    const intakes = yield* TriggerIntakes;
    const current = yield* subscriptions(loops, paused);
    yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, current);
  });

describe("TriggerIntake", () => {
  it.live(
    "checks out the work repository at HEAD and applies start labels only in the source repository",
    () =>
      Effect.gen(function* () {
        const work = RepositoryName.make("acme/demo");
        const loop = LoopFile.make({
          ...issueLoop("implement", "true"),
          trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("true") }),
          body: PromptTemplate.make("Work in {{ repo.url }}."),
          repository: Option.some(work),
          labels: Option.some(
            LoopLabels.make({
              onStart: Option.some(
                LoopLabelChange.make({ add: [GitHubLabelName.make("working")] }),
              ),
            }),
          ),
        });
        const current = yield* subscriptions([loop]);
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: repository }, { name: work }],
        });
        const instance = LoadedInstance.make({ ...current.instance, config });
        const writes: Array<readonly [RepositoryName, number]> = [];
        const labels = testLoopEffects.pipe(
          Layer.provide([
            fixedInstanceLayer(instance),
            Layer.succeed(GitHubItemWriter)({
              updateLabels: (repo, number) =>
                Effect.sync(() => {
                  writes.push([repo, number]);
                  return [];
                }),
            }),
          ]),
        );
        const tokens: Array<RepositoryName> = [];
        const credentials = Layer.succeed(CodeHost)({
          cloneUrl: (repo) => `https://code.example/${repo}.git`,
          webUrl: (repo) => `https://code.example/${repo}`,
          credential: (repo) =>
            Effect.sync(() => {
              tokens.push(repo);
              return workerCredential(Redacted.make(TOKEN));
            }),
        });
        const checkouts: Array<readonly [string, string]> = [];
        const attemptRuntime = stubAttemptRuntime(new StubStorage(), ({ request }) =>
          Effect.sync(() => {
            checkouts.push([request.spec.repository, request.spec.revision]);
            return "Done.";
          }),
        );
        yield* withLocalEngine({ credentials, labels, attemptRuntime }, ({ engine }) =>
          Effect.gen(function* () {
            const intakes = yield* TriggerIntakes;
            const subscribed = yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, {
              ...current,
              instance,
            });
            const intake = intakes.make(gitHubPluginName, gitHubHandlers("app"), subscribed);
            const head = CommitSha.make("b".repeat(40));
            const observation = yield* observedGitHubItem(
              repository,
              {
                stream: pullRequestStream.name,
                item: gitHubItemKey(repository, 28),
                number: 28,
                contentHash: "a".repeat(64),
                payload: {
                  ...issuePayload(28, null),
                  headRefOid: head,
                  merged: false,
                  url: `https://github.com/${repository}/pull/28`,
                },
                revision: Option.some(head),
              },
              CycleGeneration.make(0),
            );
            const result = yield* intake.observe(observation);
            const claimed = result.submissions[0];
            assert(claimed?._tag === "Claimed");
            const finished = yield* waitFor(engine, claimed.runId, "Succeeded");
            assert.include(finished.task, "Work in https://code.example/acme/demo.");
            assert.strictEqual(finished.repository, work);
          }).pipe(
            Effect.provide([
              intakeTestLayer({ budgets: emptyCycleBudgets, runs: engine, host: credentials }),
              labels,
            ]),
          ),
        );
        assert.deepStrictEqual(tokens, [work]);
        assert.deepStrictEqual(checkouts, [[work, "HEAD"]]);
        assert.deepStrictEqual(writes, [[RepositoryName.make("basaltbytes/usine"), 28]]);
      }),
    LIVE_TEST_TIMEOUT,
  );

  it.effect(
    "evaluates if in the source and the prompt and approval in the selected work repository",
    () => {
      const { submitted, runs } = claimingRuns();
      return Effect.gen(function* () {
        const intakes = yield* TriggerIntakes;
        const work = RepositoryName.make("other/project");
        const loops = [
          Option.some(work),
          Option.some({ expression: Source.make("'other/project'") }),
          Option.some({ expression: Source.make("'outside/project'") }),
          Option.some({ expression: Source.make("'excluded/project'") }),
        ].map((setting, index) =>
          LoopFile.make({
            ...issueLoop(`develop-${index}`, "repo.name == 'BasaltBytes/Usine'"),
            selector: Option.some(
              Selector.make({ repos: Option.some([repository, work]), tags: Option.none() }),
            ),
            repository: setting,
            body: PromptTemplate.make("Implement in {{ repo.name }}."),
            approval: Source.make("repo.name == 'other/project'"),
          }),
        );
        const current = yield* subscriptions([]);
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: repository }, { name: work }, { name: "excluded/project" }],
        });
        const subscribed = yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, {
          ...current,
          instance: LoadedInstance.make({ ...current.instance, config, loops }),
        });
        const intake = intakes.make(gitHubPluginName, gitHubHandlers("app"), subscribed);
        const result = yield* observeIssue(intake, 28, null);
        assert.deepStrictEqual(
          result.failures.map(({ stage }) => stage),
          ["repository", "repository"],
        );
        assert.strictEqual(submitted.length, 2);
        for (const submission of submitted) {
          assert.strictEqual(submission.repository, work);
          assert.strictEqual(submission.revision, "HEAD");
          assert.strictEqual(submission.approval, "required");
          assert.strictEqual(submission.itemKey, gitHubItemKey(repository, 28));
          assert.match(submission.task, /^Implement in other\/project\./u);
          assert.isTrue(
            submission.task.endsWith(
              "If you open a GitHub issue during this run, add a line [usine:issue <number>] to your final report for each issue you opened.",
            ),
          );
        }
      }).pipe(Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs })));
    },
  );

  it.effect("preserves the original subscription key until a work repository is selected", () =>
    Effect.gen(function* () {
      const loop = issueLoop("plan", "item.state == 'OPEN'");
      const { instance } = yield* subscriptions([loop]);
      const key = (file: LoopFile) =>
        subscribedLoop(instance, file, issueStream, DateTime.makeUnsafe(0)).key;
      assert.strictEqual(key(loop), `["github.issue","item.state == 'OPEN'",[],[],null,{}]`);
      const directed = LoopFile.make({ ...loop, repository: Option.some(repository) });
      assert.notStrictEqual(key(directed), key(loop));
      assert.notStrictEqual(
        key(directed),
        key(LoopFile.make({ ...loop, repository: Option.some(RepositoryName.make("acme/demo")) })),
      );
    }),
  );

  it.effect("keeps the dedup keys and Run IDs that GitHub items had before the intake", () => {
    const { submitted, runs } = claimingRuns();
    return Effect.gen(function* () {
      const intake = yield* gitHubIntake([issueLoop("develop", "true")]);
      yield* observeIssue(intake, 28, null);
      yield* observeIssue(intake, 28, null, 2);

      // The strings the poll built before the intake, for issue #28 with this content hash.
      const before = `["develop","basaltbytes/usine",28,"${"none".padEnd(64, "0")}"]`;
      const afterReset = `["develop","basaltbytes/usine",28,"${"none".padEnd(64, "0")}",2]`;
      assert.deepStrictEqual(
        submitted.map(({ event }) => [event.id, event.dedupKey]),
        [
          [before, before],
          [afterReset, afterReset],
        ],
      );
    }).pipe(Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs })));
  });

  it("keeps the dedup key that a schedule tick had before the intake", () => {
    // The string the schedule triggers built before the intake, for the 09:00 UTC tick.
    assert.strictEqual(
      observationDedupKey(LoopNameSchema.make("nightly"), {
        fingerprint: ["basaltbytes/usine", "2026-08-31T09:00:00.000Z"],
        cycleGeneration: CycleGeneration.make(0),
      }),
      '["nightly","basaltbytes/usine","2026-08-31T09:00:00.000Z"]',
    );
  });

  it.effect(
    "reports an if: that fails on an item as one need of the GitHub source, gone once the item evaluates",
    () => {
      const { submitted, runs } = claimingRuns();
      return Effect.gen(function* () {
        const intake = yield* gitHubIntake([
          issueLoop("plan", 'item.milestone.title == "v1"'),
          issueLoop("triage", "true"),
        ]);
        const item = gitHubItemKey(repository, 28);
        const key = evaluationFailureKey(LoopNameSchema.make("plan"), item);
        assert.strictEqual(key, `evaluation:plan:${item}`);

        const failed = yield* observeIssue(intake, 28, null);
        assert.deepStrictEqual(
          failed.failures.map(({ loop, stage }) => [loop, stage]),
          [["plan", "if"]],
        );
        // The item's other loop still runs.
        assert.deepStrictEqual(
          submitted.map(({ loop }) => loop),
          ["triage"],
        );
        const needs = yield* currentNeeds;
        assert.deepStrictEqual(
          needs.map(({ id }) => id),
          [`source-failure:github:${key}`],
        );
        assert.deepStrictEqual(needs[0]?.failure.repository, Option.some(repository));
        assert.strictEqual(needs[0]?.failure.data["errorTag"], "ExpressionEvaluationError");
        assert.match(
          needs[0]?.failure.message ?? "",
          /^Loop "plan": if: failed on issue \\#28: No such key: title/u,
        );

        // The same state again keeps one entry.
        yield* observeIssue(intake, 28, null);
        const repeated = yield* currentNeeds;
        assert.strictEqual(repeated.length, 1);

        const evaluated = yield* observeIssue(intake, 28, "v1");
        assert.deepStrictEqual(evaluated.failures, []);
        const recovered = yield* currentNeeds;
        assert.deepStrictEqual(recovered, []);
      }).pipe(Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs })));
    },
  );

  it.effect("clears a loop's failure when its item is gone, or the loop is paused or changed", () =>
    Effect.gen(function* () {
      const plan = issueLoop("plan", 'item.milestone.title == "v1"');
      const intake = yield* gitHubIntake([plan]);
      const expectFailures = (count: number) =>
        currentFailures.pipe(Effect.map((failures) => assert.strictEqual(failures.length, count)));

      yield* observeIssue(intake, 28, null);
      yield* reconcileWith([plan]);
      yield* expectFailures(1);
      yield* reconcileWith([plan], [plan.name]);
      yield* expectFailures(0);

      yield* observeIssue(intake, 28, null);
      yield* reconcileWith([issueLoop("plan", 'item.milestone.title == "v2"')]);
      yield* expectFailures(0);

      yield* observeIssue(intake, 28, null);
      yield* reconcileWith([]);
      yield* expectFailures(0);

      yield* observeIssue(intake, 28, null);
      const gone = yield* intake.gone(
        issueStream.name,
        Option.some(repository),
        gitHubItemKey(repository, 28),
      );
      assert.deepStrictEqual(gone, { revokedRuns: 0, projectionMarkedGone: true });
      yield* expectFailures(0);
    }).pipe(
      Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs: unusedRunEngine() })),
    ),
  );

  it.effect("stores the observed item's projection, and refuses an item without changedAt", () => {
    const stored: Array<ItemProjection> = [];
    return Effect.gen(function* () {
      const intake = yield* gitHubIntake([]);
      const observation = yield* observedIssue(28, null);
      const result = yield* intake.observe(observation);
      assert.deepStrictEqual(result, { submissions: [], revokedRuns: 0, failures: [] });
      assert.deepStrictEqual(
        stored.map(({ itemKey, stream, ordinal, payload }) => [itemKey, stream, ordinal, payload]),
        [[gitHubItemKey(repository, 28), "github.issue", 28, issuePayload(28, null)]],
      );

      const previous = yield* intake.contract.previous(observation.item);
      assert.deepStrictEqual(previous, Option.some(observation.payload));
      const foreign = yield* intake.contract
        .previous(ItemKey.make('["other","28"]'))
        .pipe(Effect.flip);
      assert.match(foreign.message, /github namespace/u);
      const [row] = stored;
      assert(row !== undefined);
      stored[0] = ItemProjection.make({ ...row, source: PluginName.make("other") });
      const unrelated = yield* intake.contract.previous(observation.item);
      assert.isTrue(Option.isNone(unrelated));
      const refused = yield* intake.contract
        .observe({ ...observation, changedAt: Option.none() })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "PluginError");
      assert.match(refused.message, /has no changedAt/u);
    }).pipe(
      Effect.provide(
        intakeTestLayer({
          budgets: emptyCycleBudgets,
          runs: unusedRunEngine(),
          projections: {
            get: (key) =>
              Effect.succeed(Option.fromUndefinedOr(stored.find((row) => row.itemKey === key))),
            list: () => Effect.succeed([]),
            target: (id) => Effect.succeed({ kind: "item", id }),
            unsettled: () => Effect.succeed([]),
          },
          items: {
            upsert: (item) => Effect.sync(() => stored.push(item)).pipe(Effect.as(true)),
            markGone: () => Effect.succeed(true),
          },
        }),
      ),
    );
  });

  it.effect(
    "records the status reports of each plugin, and gives resets only to the source of each item",
    () =>
      Effect.gen(function* () {
        const intakes = yield* TriggerIntakes;
        const status = yield* SourceStatus;
        const current = { ...(yield* subscriptions([])), loops: [] };
        const github = intakes.make(gitHubPluginName, gitHubHandlers("app"), current);
        const schedule = intakes.make(schedulePluginName, scheduleHandlers, current);
        const other = PluginName.make("sentry");

        yield* github.completed(repository);
        yield* github.contract.signal(repository);
        yield* status.refreshed(gitHubPluginName, repository);
        const report = yield* status.report(gitHubPluginName);
        const read = report.repositories.get("basaltbytes/usine");
        assert(
          read !== undefined && Option.isSome(read.completedAt) && Option.isSome(read.signalAt),
        );
        assert(Option.isSome(report.refreshedAt));
        const unreported = yield* status.report(other);
        assert.strictEqual(unreported.repositories.size, 0);

        const otherResets = yield* intakes.make(other, scheduleHandlers, current).resets;
        assert.deepStrictEqual(
          otherResets.map(({ item, repository }) => [item, Option.isNone(repository)]),
          [["opaque", true]],
        );
        const githubResets = yield* github.resets;
        assert.deepStrictEqual(
          githubResets.map(({ item }) => item),
          [gitHubItemKey(repository, 28)],
        );
        const scheduleResets = yield* schedule.resets;
        assert.deepStrictEqual(scheduleResets, []);
      }).pipe(
        Effect.provide(
          intakeTestLayer({
            budgets: {
              ...emptyCycleBudgets,
              pendingResets: Effect.succeed([
                CycleBudgetReset.make({
                  itemKey: ItemKey.make("opaque"),
                  source: PluginName.make("sentry"),
                  generation: CycleGeneration.make(1),
                  ciSeen: true,
                }),
                CycleBudgetReset.make({
                  itemKey: gitHubItemKey(repository, 28),
                  source: PluginName.make("github"),
                  generation: CycleGeneration.make(1),
                  ciSeen: true,
                }),
                // No CI reconcile has seen this reset yet, so the source doesn't get it.
                CycleBudgetReset.make({
                  itemKey: gitHubItemKey(repository, 29),
                  source: PluginName.make("github"),
                  generation: CycleGeneration.make(1),
                  ciSeen: false,
                }),
              ]),
            },
            runs: unusedRunEngine(),
          }),
        ),
      ),
  );

  it.effect("gives as the last hint the latest signal or refresh of a plugin", () =>
    Effect.gen(function* () {
      const status = yield* SourceStatus;
      const hintAt = Effect.map(status.report(gitHubPluginName), (report) =>
        Option.map(lastHintAt(report), DateTime.formatIso),
      );
      const never = yield* hintAt;
      assert.deepStrictEqual(never, Option.none());

      yield* status.completed(gitHubPluginName, repository);
      const unhinted = yield* hintAt;
      assert.deepStrictEqual(unhinted, Option.none());

      yield* TestClock.adjust("1 minute");
      yield* status.signal(gitHubPluginName, repository);
      const signalled = yield* hintAt;
      assert.deepStrictEqual(signalled, Option.some("1970-01-01T00:01:00.000Z"));

      yield* TestClock.adjust("1 minute");
      yield* status.refreshed(gitHubPluginName, repository);
      yield* status.signal(schedulePluginName, repository);
      const refreshed = yield* hintAt;
      assert.deepStrictEqual(refreshed, Option.some("1970-01-01T00:02:00.000Z"));
    }).pipe(Effect.provide(SourceStatus.layer)),
  );

  it.effect("revokes no queued run of a schedule loop when a tick doesn't match it", () => {
    const { submitted, runs: claiming } = claimingRuns();
    const revoked: Array<readonly [LoopName, ItemKey]> = [];
    const runs = unusedRunEngine({
      submit: claiming.submit,
      revoke: (loop, item) =>
        Effect.sync(() => {
          revoked.push([loop, item]);
          return [RunId.make("run-queued")];
        }),
    });
    const scheduleLoop = (name: string, condition: string) =>
      LoopFile.make({
        name: LoopNameSchema.make(name),
        trigger: Trigger.make({
          on: scheduleStream.name,
          if: Source.make(condition),
          settings: { cron: "0 9 * * *", tz: "UTC" },
        }),
        selector: Option.none(),
        approval: "none",
        step: StepName.make("run"),
        agent: agent.name,
        body: PromptTemplate.make("Run maintenance."),
      });
    return Effect.gen(function* () {
      const intakes = yield* TriggerIntakes;
      const current = yield* subscriptions([
        scheduleLoop("nightly", "true"),
        scheduleLoop("weekly", "false"),
      ]);
      const subscribed = yield* intakes.reconcile(
        schedulePluginName,
        [scheduleStream.name],
        current,
      );
      const intake = intakes.make(schedulePluginName, scheduleHandlers, subscribed);
      const result = yield* intake.observe({
        stream: scheduleStream.name,
        repository: Option.some(repository),
        ordinal: 0,
        settledAt: Option.none(),
        item: ItemKey.make('["schedule","basaltbytes/usine"]'),
        cycleGeneration: CycleGeneration.make(0),
        payload: {
          tick: {
            scheduledAt: "2026-08-31T09:00:00.000Z",
            scheduledAtLocal: "2026-08-31T09:00:00.000+00:00[UTC]",
            cron: "0 9 * * *",
            tz: "UTC",
          },
        },
        changedAt: Option.none(),
        fingerprint: [repository, "2026-08-31T09:00:00.000Z"],
        revision: Option.none(),
        loops: Option.none(),
        revokeScope: "all",
      });
      assert.deepStrictEqual(
        submitted.map(({ loop }) => loop),
        ["nightly"],
      );
      assert.deepStrictEqual(revoked, []);
      assert.strictEqual(result.revokedRuns, 0);
    }).pipe(Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs })));
  });

  it.effect("refuses a repository-scoped observation without a repository", () =>
    Effect.gen(function* () {
      const intake = yield* gitHubIntake([issueLoop("develop", "true")]);
      const observation = yield* observedIssue(28, null);
      const error = yield* intake
        .observe({ ...observation, repository: Option.none() })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PluginError");
      assert.include(error.message, "wrong repository scope");
    }).pipe(
      Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs: unusedRunEngine() })),
    ),
  );

  it.effect("refuses an observation on an unregistered stream", () =>
    Effect.gen(function* () {
      const intakes = yield* TriggerIntakes;
      const current = { ...(yield* subscriptions([])), loops: [] };
      const intake = intakes.make(PluginName.make("sentry"), scheduleHandlers, current);
      const error = yield* intake
        .observe({
          stream: StreamName.make("sentry.issue"),
          repository: Option.some(repository),
          ordinal: 0,
          settledAt: Option.none(),
          item: ItemKey.make("sentry:1"),
          cycleGeneration: CycleGeneration.make(0),
          payload: {},
          changedAt: Option.some(DateTime.makeUnsafe(0)),
          fingerprint: ["sentry", 1],
          revision: Option.none(),
          loops: Option.none(),
          revokeScope: "all",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PluginError");
    }).pipe(
      Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs: unusedRunEngine() })),
    ),
  );
});

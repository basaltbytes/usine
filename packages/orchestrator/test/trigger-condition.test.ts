import {
  ItemProjectionReader,
  ItemContentHash,
  ItemProjection,
} from "@usine/engine/item-projection";
import { itemProjectionReaderLayer } from "./support/polling.ts";
import { configurationCodeHost } from "../src/credentials.ts";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { GitHubLabelName } from "@usine/core/label";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { EnginePersistenceError, Submission } from "@usine/engine/engine";
import {
  type AdmissionSettings,
  savedSettings,
  TriggerCondition,
} from "@usine/engine/trigger-condition";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApiError } from "@usine/github/github-app";
import {
  ContentHash,
  GitHubItemNotFoundError,
  GitHubPolling,
  IssueSnapshot,
  PullRequestSnapshot,
} from "@usine/github/polling";
import { StreamCatalog } from "@usine/config/stream";
import { PluginName } from "@usine/core/plugin";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Schema, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { sourceFailureNeeds } from "../src/operator/source-failures.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { pingStream, pongLoop, testPlugin, testSource } from "./plugins/support.ts";
import { attachedSourcesLayer, gitHubSourcesLayer } from "./support/sources.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { sizedPullRequestKey, sizeOf } from "./support/pull-request-size.ts";
import { payload as openPullRequest } from "./support/reconcile.ts";
import { unmovedBaseRefHead } from "./support/polling.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream, scheduleStream } from "./support/streams.ts";
import { Cron, TimeZone } from "@usine/core/trigger";

const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [{ name: "basaltbytes/usine" }],
});

const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement the issue."),
});

const issueLoop = LoopFile.make({
  name: LoopName.make("start-dev"),
  trigger: Trigger.make({ on: issueStream.name, if: Source.make('item.state == "OPEN"') }),
  selector: Option.none(),
  approval: "none",
  step: StepName.make("run"),
  agent: agent.name,
  body: PromptTemplate.make("Implement issue {{ item.number }}."),
});

const scheduleLoop = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(Cron)("0 3 * * *");
  const decodedValue2 = yield* Schema.decodeEffect(TimeZone)("UTC");
  return LoopFile.make({
    ...issueLoop,
    name: LoopName.make("nightly"),
    trigger: Trigger.make({
      on: scheduleStream.name,
      if: Source.make("true"),
      settings: { cron: decodedValue1, tz: decodedValue2 },
    }),
  });
});

const instance = Effect.gen(function* () {
  const fixtureConfig = yield* config;
  const fixtureScheduleLoop = yield* scheduleLoop;
  return LoadedInstance.make({
    config: fixtureConfig,
    agents: [agent],
    invalidAgents: [],
    loops: [issueLoop, fixtureScheduleLoop],
    quarantinedLoops: [],
    warnings: [],
  });
});

const submissionFor = (loop: LoopName, itemKey: string) =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`event-${loop}`),
      dedupKey: DedupKey.make(`dedup-${loop}`),
      payload: {},
      receivedAt: DateTime.makeUnsafe("2026-09-18T04:08:10Z"),
    }),
    itemKey: ItemKey.make(itemKey),
    loop,
    step: StepName.make("run"),
    approval: "none",
    repository: RepositoryName.make("basaltbytes/usine"),
    revision: RepositoryRevision.make("HEAD"),
    task: AttemptTask.make("Implement issue 28."),
    agent: agent.agent,
  });

const layerWith = (
  github: GitHubPolling["Service"],
  current: Layer.Layer<CurrentInstance, Schema.SchemaError> = Layer.unwrap(
    Effect.map(instance, fixedInstanceLayer),
  ),
  projections = itemProjectionReaderLayer,
) =>
  triggerConditionLayer.pipe(
    Layer.provide(projections),
    Layer.provide(CiFixRecheck.layer),
    Layer.provide(gitHubSourcesLayer),
    Layer.provide(Layer.succeed(GitHubPolling, github)),
    Layer.provide(appIdentityKind),
    Layer.provide(celWithStreams),
    Layer.provide(current),
  );

const failingGitHub: GitHubPolling["Service"] = {
  itemLabels: () => Effect.die("unused item labels"),
  baseRefHead: unmovedBaseRefHead,
  checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
  changes: () => Effect.die("unused"),
  labels: () => Effect.die("unused"),
  snapshot: () =>
    Effect.fail(
      GitHubApiError.make({
        operation: "fetch-issue-snapshot",
        status: Option.some(502),
        message: "GitHub returned HTTP status 502",
      }),
    ),
};

/** Issue 28, open with `labels`. */
const openIssue = (labels: ReadonlyArray<string>) =>
  IssueSnapshot.make({
    payload: {
      number: 28,
      title: "Issue 28",
      body: "",
      url: "https://github.com/basaltbytes/usine/issues/28",
      state: "OPEN",
      stateReason: null,
      createdAt: "2026-09-18T04:00:00Z",
      updatedAt: "2026-09-18T04:08:10Z",
      closedAt: null,
      author: null,
      issueType: null,
      milestone: null,
      labelEvents: {},
      labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
      assignees: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
    },
    contentHash: ContentHash.make("c".repeat(64)),
  });

/** GitHub with issue 28 open. */
const openIssueGitHub: GitHubPolling["Service"] = {
  ...failingGitHub,
  snapshot: () => Effect.succeed(openIssue([])),
};

/** GitHub with issue 28 open and labeled `ready`. */
const labelledIssueGitHub: GitHubPolling["Service"] = {
  ...failingGitHub,
  snapshot: () => Effect.succeed(openIssue(["ready"])),
};

describe("TriggerCondition", () => {
  it.effect("rechecks the source issue and defers the event if its projection cannot be read", () =>
    Effect.gen(function* () {
      const work = RepositoryName.make("acme/demo");
      const source = RepositoryName.make("basaltbytes/usine");
      const queued = Submission.make({
        ...submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
        repository: work,
      });
      const fixture = yield* instance;
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: work }, { name: source }],
      });
      const current = fixedInstanceLayer(
        LoadedInstance.make({
          ...fixture,
          config,
          loops: [LoopFile.make({ ...issueLoop, repository: Option.some(work) })],
        }),
      );
      const projection = ItemProjection.make({
        itemKey: queued.itemKey,
        repository: Option.some(source),
        source: PluginName.make("github"),
        stream: issueStream.name,
        ordinal: 28,
        contentHash: ItemContentHash.make("observed"),
        payload: {},
      });
      const reads: Array<RepositoryName> = [];
      const github = {
        ...openIssueGitHub,
        snapshot: (repository: RepositoryName) =>
          Effect.sync(() => {
            reads.push(repository);
            return openIssue([]);
          }),
      };
      const recheck = (get: ItemProjectionReader["Service"]["get"]) =>
        TriggerCondition.use((condition) => condition.recheck(queued)).pipe(
          Effect.provide(
            layerWith(
              github,
              current,
              Layer.effect(
                ItemProjectionReader,
                ItemProjectionReader.useSync((reader) => ({ ...reader, get })),
              ).pipe(Layer.provide(itemProjectionReaderLayer)),
            ),
          ),
        );
      const matched = yield* recheck(() => Effect.succeedSome(projection));
      assert.strictEqual(matched._tag, "Matches");
      const unavailable = yield* recheck(() =>
        Effect.fail(
          EnginePersistenceError.make({
            operation: "read projection",
            cause: new Error("offline"),
          }),
        ),
      );
      assert.strictEqual(unavailable._tag, "Undetermined");
      const missing = yield* recheck(() => Effect.succeedNone);
      assert.strictEqual(missing._tag, "Undetermined");
      assert.deepStrictEqual(reads, [source]);
    }),
  );

  it.effect("reports the recheck undetermined when the fresh snapshot cannot be fetched", () =>
    Effect.gen(function* () {
      const condition = yield* TriggerCondition;
      const recheck = yield* condition.recheck(
        submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
      );
      assert.strictEqual(recheck._tag, "Undetermined");
    }).pipe(Effect.provide(layerWith(failingGitHub))),
  );

  it.effect("reports the Item gone when GitHub no longer has it", () =>
    Effect.gen(function* () {
      const condition = yield* TriggerCondition;
      const recheck = yield* condition.recheck(
        submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
      );
      assert.strictEqual(recheck._tag, "ItemGone");
    }).pipe(
      Effect.provide(
        layerWith({
          ...failingGitHub,
          snapshot: (repository, item) =>
            Effect.fail(
              GitHubItemNotFoundError.make({
                operation: "fetch-issue-snapshot",
                item: item.number,
                message: `GitHub has no issue ${item.number} in ${repository}`,
              }),
            ),
        }),
      ),
    ),
  );

  it.effect(
    "interrupts a hung snapshot and reports the recheck undetermined after five seconds",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const github: GitHubPolling["Service"] = {
          ...failingGitHub,
          snapshot: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        };
        const fiber = yield* Effect.gen(function* () {
          const condition = yield* TriggerCondition;
          return yield* condition.recheck(
            submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
          );
        }).pipe(Effect.provide(layerWith(github)), Effect.forkChild);

        yield* Deferred.await(started);
        yield* TestClock.adjust("4 seconds");
        assert.isUndefined(fiber.pollUnsafe());
        yield* TestClock.adjust("1 second");
        const fiberResult = yield* Fiber.join(fiber);
        assert.strictEqual(fiberResult._tag, "Undetermined");
        const interruptedDone = yield* Deferred.isDone(interrupted);
        assert.isTrue(interruptedDone);
      }),
  );

  it.effect(
    "re-checks against the current instance, so a reload that removes a Loop drops its Events",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const fixtureScheduleLoop = yield* scheduleLoop;

        const current = yield* SubscriptionRef.make(fixtureInstance);
        const reloadable = Layer.succeed(CurrentInstance)({
          get: SubscriptionRef.get(current),
          changes: SubscriptionRef.changes(current),
          reload: Effect.die("the test swaps the instance itself"),
          writes: Effect.succeed([]),
          registerWorkers: () => Effect.void,
          commit: () => Effect.die("the test swaps the instance itself"),
        });
        const submission = submissionFor(
          fixtureScheduleLoop.name,
          '["schedule","basaltbytes/usine"]',
        );
        yield* Effect.gen(function* () {
          const condition = yield* TriggerCondition;
          const triggerMatch = yield* condition.recheck(submission);
          assert(triggerMatch._tag === "Matches");
          assert.deepStrictEqual(triggerMatch.settings.itemMode, Option.none());
          yield* SubscriptionRef.set(
            current,
            LoadedInstance.make({ ...fixtureInstance, loops: [issueLoop] }),
          );
          const currentTriggerMatch = yield* condition.recheck(submission);
          assert.strictEqual(currentTriggerMatch._tag, "NoLongerMatches");
        }).pipe(Effect.provide(layerWith(failingGitHub, reloadable)));
      }),
  );

  it.effect(
    "refreshes item access and worker targets without rendering the queued task again",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const workers = Option.some(fixtureInstance.config.workers.map(({ name }) => name));
        const edited = LoadedInstance.make({
          ...fixtureInstance,
          loops: [LoopFile.make({ ...issueLoop, item: "exclusive", workers })],
        });
        const queued = Submission.make({
          ...submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
          itemMode: Option.some("shared"),
        });
        const recheck = yield* TriggerCondition.use((condition) => condition.recheck(queued)).pipe(
          Effect.provide(layerWith(openIssueGitHub, fixedInstanceLayer(edited))),
        );
        assert(recheck._tag === "Matches");
        assert.deepStrictEqual(recheck.settings, {
          ...savedSettings(queued),
          itemMode: Option.some("exclusive"),
          loopWorkers: workers,
        } satisfies AdmissionSettings);
      }),
  );

  // Catches a queued run that records the size from before the run that it waited for.
  it.effect("returns the size of a pull request from the recheck's own read", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const loop = LoopFile.make({
        ...issueLoop,
        name: LoopName.make("review"),
        trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("true") }),
        body: PromptTemplate.make("Review."),
      });
      const seen = sizeOf(1303, 116, "b");
      const open = yield* openPullRequest;
      const github: GitHubPolling["Service"] = {
        ...failingGitHub,
        snapshot: () =>
          Effect.succeed(
            PullRequestSnapshot.make({
              payload: {
                ...open,
                additions: seen.additions,
                deletions: seen.deletions,
                headRefOid: seen.head,
                changedFiles: seen.changedFiles,
              },
              contentHash: ContentHash.make("c".repeat(64)),
            }),
          ),
      };
      const loaded = LoadedInstance.make({ ...fixtureInstance, loops: [loop] });
      const recheck = yield* TriggerCondition.use((condition) =>
        condition.recheck(submissionFor(loop.name, sizedPullRequestKey)),
      ).pipe(Effect.provide(layerWith(github, fixedInstanceLayer(loaded))));
      assert(recheck._tag === "Matches");
      assert.deepStrictEqual(recheck.size, Option.some(seen));
    }),
  );

  it.effect("opens a queued trigger match with its saved settings after the Loop changes", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const edited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...issueLoop, approval: "required", permissions: "read" })],
      });
      const queued = submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]');
      const recheck = yield* Effect.gen(function* () {
        return yield* (yield* TriggerCondition).recheck(queued);
      }).pipe(Effect.provide(layerWith(openIssueGitHub, fixedInstanceLayer(edited))));
      assert(recheck._tag === "Matches");
      assert.deepStrictEqual(recheck.settings, savedSettings(queued));
    }),
  );

  it.effect("rechecks a queued Event against the labels its trigger declares", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const recheck = (label: string) => {
        const labelled = LoadedInstance.make({
          ...fixtureInstance,
          loops: [
            LoopFile.make({
              ...issueLoop,
              trigger: Trigger.make({ on: issueStream.name, label: [GitHubLabelName.make(label)] }),
            }),
          ],
        });
        return Effect.gen(function* () {
          return yield* (yield* TriggerCondition).recheck(
            submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]'),
          );
        }).pipe(Effect.provide(layerWith(labelledIssueGitHub, fixedInstanceLayer(labelled))));
      };
      assert.strictEqual((yield* recheck("Ready"))._tag, "Matches");
      assert.strictEqual((yield* recheck("blocked"))._tag, "NoLongerMatches");
    }),
  );

  it.effect(
    "opens a queued Event with its saved settings when the Item's labels don't decode",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const labelled = LoadedInstance.make({
          ...fixtureInstance,
          loops: [
            LoopFile.make({
              ...issueLoop,
              trigger: Trigger.make({
                on: issueStream.name,
                label: [GitHubLabelName.make("ready")],
              }),
            }),
          ],
        });
        // GitHub label names have no surrounding whitespace, so this payload's labels don't decode.
        const undecodable: GitHubPolling["Service"] = {
          ...failingGitHub,
          snapshot: () => Effect.succeed(openIssue([" padded "])),
        };
        const queued = submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]');
        const recheck = yield* Effect.gen(function* () {
          return yield* (yield* TriggerCondition).recheck(queued);
        }).pipe(Effect.provide(layerWith(undecodable, fixedInstanceLayer(labelled))));
        assert(recheck._tag === "Undetermined");
        assert.deepStrictEqual(recheck.settings, savedSettings(queued));
      }),
  );

  it.effect(
    "opens a queued trigger match with the loaded definition of its Agent, also when the Item can't be read",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const corrected = AgentFile.make({ ...agent, model: ModelId.make("gpt-5.6-terra") });
        const edited = LoadedInstance.make({ ...fixtureInstance, agents: [corrected] });
        const queued = submissionFor(issueLoop.name, '["github","basaltbytes/usine",28]');
        const expected = { ...savedSettings(queued), agent: corrected.agent };
        for (const github of [openIssueGitHub, failingGitHub]) {
          const recheck = yield* Effect.gen(function* () {
            return yield* (yield* TriggerCondition).recheck(queued);
          }).pipe(Effect.provide(layerWith(github, fixedInstanceLayer(edited))));
          assert(recheck._tag === "Matches" || recheck._tag === "Undetermined");
          assert.deepStrictEqual(recheck.settings, expected);
        }
      }),
  );

  it.effect(
    "reports the recheck undetermined and a source failure when the source's current never answers",
    () =>
      Effect.gen(function* () {
        const stream = { ...pingStream("hanging.ping"), subject: "item" as const };
        const hanging = testPlugin("hanging", { streams: [stream] });
        const source = testSource([stream.name], () => Effect.never, {
          current: Option.some(() => Effect.never),
        });
        const fixtureInstance = yield* instance;
        const loop = LoopFile.make({ ...pongLoop(stream.name), agent: agent.name });
        const loaded = LoadedInstance.make({ ...fixtureInstance, loops: [loop] });
        const layer = triggerConditionLayer.pipe(
          Layer.provide(itemProjectionReaderLayer),
          Layer.provide(configurationCodeHost),
          Layer.provideMerge(attachedSourcesLayer([hanging], [{ plugin: hanging, source }])),
          Layer.provide(Layer.succeed(CiFixRecheck)({ recheck: () => Effect.die("unused") })),
          Layer.provide(
            Layer.merge(MarcbachmannCelLayer, StreamCatalog.make([stream]).pipe(Layer.orDie)),
          ),
          Layer.provide(fixedInstanceLayer(loaded)),
        );
        yield* Effect.gen(function* () {
          const queued = submissionFor(loop.name, "hanging:1");
          const fiber = yield* (yield* TriggerCondition).recheck(queued).pipe(Effect.forkChild);
          // Lets the recheck reach the handler's timeout before the clock moves.
          for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
          yield* TestClock.adjust("4 seconds");
          assert.isUndefined(fiber.pollUnsafe());
          yield* TestClock.adjust("1 second");
          const recheck = yield* Fiber.join(fiber);
          assert(recheck._tag === "Undetermined");
          assert.deepStrictEqual(recheck.settings, savedSettings(queued));

          const failures = yield* (yield* SourceFailures).current;
          const needs = sourceFailureNeeds(failures);
          assert.deepStrictEqual(
            needs.map(({ id, source, failure }) => ({ id, source, code: failure.code })),
            [
              {
                id: "source-failure:hanging:supervisor:handler:current",
                source: PluginName.make("hanging"),
                code: "usine.plugin_handler_failed",
              },
            ],
          );
        }).pipe(Effect.provide(layer));
      }),
  );
});

// @module-tag git
import { itemProjectionReaderLayer } from "../support/polling.ts";
import { gitHubHostOverStore } from "../support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { webRequest } from "../../../../tooling/test/http.mts";
import { idleCiMonitor } from "../support/ci.ts";
import { NodeCrypto, NodeFileSystem, NodePath, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { AgentFile } from "@usine/config/agent";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName } from "@usine/core/loop";
import { Selector } from "@usine/config/selector";
import { UsineConfig } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { InstanceDirectory } from "@usine/core/instance";
import { RunEngine } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApp } from "@usine/github/github-app";
import { withAppIdentity } from "../support/github-app.ts";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { IssuePayload, GitHubPolling } from "@usine/github/polling";
import { localSecretsLayer } from "@usine/github/local-secrets";
import {
  Config,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { gitHubCodeHostLayer } from "../../src/credentials.ts";
import { TestPolling, testPollingLayer } from "../support/polling.ts";
import { CiFixRecheck } from "../../src/ci/fix-recheck.ts";
import { triggerConditionLayer } from "../../src/trigger-condition.ts";
import { gitHubSourcesLayer } from "../support/sources.ts";
import { BrainSpec } from "@usine/core/agent/brain";
import { layer as localWorkerLayer } from "../../src/local.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { layer as durableAttemptRuntimeLayer } from "@usine/durable/live";
import { harnessesLive } from "@usine/agents/harness/node";
import { hostLoginLockLayer } from "@usine/executor";
import { catalogPools } from "../support/pools.ts";
import { celWithStreams } from "../support/streams.ts";
import { issueStream } from "../support/streams.ts";
import { intakeLayer } from "../support/intake.ts";

const PositiveIntFromString = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
);

const GitHubComment = Schema.Struct({
  id: Schema.Finite,
  body: Schema.NullOr(Schema.String),
  user: Schema.Struct({ login: Schema.String }),
});
const GitHubComments = Schema.Array(GitHubComment);

const repositoryApi = (repository: RepositoryName): string =>
  `https://api.github.com/repos/${repository
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;

const requestJson = Effect.fn("agentIntegration.requestJson")(function* <A>(options: {
  readonly body?: Schema.Json;
  readonly expectedStatus: number;
  readonly method?: string;
  readonly schema: Schema.Codec<A, unknown, never>;
  readonly token: string;
  readonly url: string;
}) {
  const init: RequestInit = {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${options.token}`,
      "content-type": "application/json",
      "x-github-api-version": "2026-03-10",
    },
  };
  if (options.method !== undefined) init.method = options.method;
  if (options.body !== undefined) init.body = jsonKey(options.body);
  const response = yield* webRequest(options.url, init).pipe(
    Effect.mapError((cause) => RequestFailed.make({ cause })),
  );
  if (response.status !== options.expectedStatus) {
    const detail = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => RequestFailed.make({ cause }),
    });
    return yield* Effect.die(
      `GitHub returned ${response.status} for ${options.method ?? "GET"} ${options.url}: ${detail}`,
    );
  }
  const valueDecoded1 = yield* Effect.tryPromise({
    try: () => response.json(),
    catch: (cause) => RequestFailed.make({ cause }),
  });
  return yield* Schema.decodeUnknownEffect(options.schema)(valueDecoded1);
});

const requestEmpty = Effect.fn("agentIntegration.requestEmpty")(function* (options: {
  readonly expectedStatus: number;
  readonly method: string;
  readonly token: string;
  readonly url: string;
}) {
  const response = yield* webRequest(options.url, {
    method: options.method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${options.token}`,
      "x-github-api-version": "2026-03-10",
    },
  }).pipe(Effect.mapError((cause) => RequestFailed.make({ cause })));
  if (response.status !== options.expectedStatus) {
    const detail = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => RequestFailed.make({ cause }),
    });
    return yield* Effect.die(
      `GitHub returned ${response.status} for ${options.method} ${options.url}: ${detail}`,
    );
  }
});

const makeInstance = (options: {
  readonly childModel: ModelId;
  readonly issueNumber: number;
  readonly kick: string;
  readonly marker: string;
  readonly repository: RepositoryName;
}) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: options.repository, tags: ["integration"] }],
      settings: { ci_poll_interval: 15 },
      workers: [{ name: "local", kind: "local", max_concurrent_attempts: 1 }],
    });
    const agent = AgentFile.make({
      name: AgentName.make("live-contract-agent"),
      harness: Harness.make("claude"),
      model: options.childModel,
      options: { effort: Effort.make("low") },
      persona: AgentPersona.make(
        "Act conservatively. Perform only the requested GitHub operation and report its result.",
      ),
    });
    const loop = LoopFile.make({
      name: LoopName.make("live-agent-contract"),
      trigger: Trigger.make({
        on: issueStream.name,
        if: Source.make(
          `item.number == ${String(options.issueNumber)} && item.comments.nodes.exists(comment, comment.body == ${jsonKey(options.kick)})`,
        ),
      }),
      selector: Option.some(
        Selector.make({ repos: Option.some([options.repository]), tags: Option.none() }),
      ),
      approval: "none",
      step: StepName.make("comment"),
      agent: agent.name,
      body: PromptTemplate.make(
        [
          "Use the subagent tool exactly once and delegate this entire task to that child.",
          `The child must use \`gh issue view ${String(options.issueNumber)} --repo ${options.repository}\` to read the issue before acting.`,
          `Then it must post exactly one comment on issue #${String(options.issueNumber)} containing these two lines:`,
          options.marker,
          "Issue title: {{ item.title }}",
          "Do not modify files, branches, labels, or any other GitHub state.",
        ].join("\n"),
      ),
    });
    return LoadedInstance.make({
      config,
      agents: [agent],
      invalidAgents: [],
      loops: [loop],
      quarantinedLoops: [],
      warnings: [],
    });
  });

const runtimeLayer = (
  credentialsDirectory: InstanceDirectory,
  runtimeDirectory: InstanceDirectory,
  instance: LoadedInstance,
) => {
  const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer);
  const app = withAppIdentity(
    GitHubApp.layer.pipe(
      Layer.provide(localSecretsLayer(credentialsDirectory).pipe(Layer.provide(platform))),
      Layer.provide(FetchHttpClient.layer),
    ),
  );
  const current = fixedInstanceLayer(instance);
  const credentials = gitHubCodeHostLayer.pipe(Layer.provide(app), Layer.provide(current));
  const polling = GitHubPolling.layer.pipe(
    Layer.provide(app),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );
  const triggerCondition = triggerConditionLayer.pipe(
    Layer.provide(itemProjectionReaderLayer),
    Layer.provide(CiFixRecheck.layer),
    Layer.provide(gitHubSourcesLayer),
    Layer.provide(polling),
    Layer.provide(app),
    Layer.provide(celWithStreams),
    Layer.provide(current),
  );
  const database = localSqliteLayer(runtimeDirectory);
  const engine = localWorkerLayer(
    runtimeDirectory,
    instance.config,
    instance.agents.map(({ harness, model, options }) =>
      BrainSpec.make({ harness, model, options }),
    ),
    {
      interruptGrace: "10 seconds",
    },
    database,
  ).pipe(
    Layer.provide(catalogPools),
    Layer.provide(credentials),
    Layer.provide(itemProjectionReaderLayer),
    Layer.provide(celWithStreams),
    Layer.provide(gitHubSourcesLayer.pipe(Layer.provide(polling))),
    Layer.provide(app),
    Layer.provide(triggerCondition),
    Layer.provide(LoopEffects.none),
    Layer.provide(
      durableAttemptRuntimeLayer.pipe(
        Layer.provide(database),
        Layer.provideMerge(harnessesLive),
        Layer.provideMerge(hostLoginLockLayer),
        Layer.provide([NodeServices.layer, NodeCrypto.layer]),
      ),
    ),
    Layer.provide(current),
  );
  const labelWriter = GitHubLabelWriter.layer.pipe(
    Layer.provide(app),
    Layer.provide(FetchHttpClient.layer),
  );
  const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
  const dependencies = Layer.mergeAll(app, engine, labelWriter, celWithStreams, parser, polling);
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

const waitForClaim = Effect.fn("agentIntegration.waitForClaim")(function* (
  polling: TestPolling["Service"],
  instance: LoadedInstance,
) {
  for (let poll = 0; poll < instance.config.settings.ciPollInterval; poll += 1) {
    const cycle = yield* polling.poll(instance);
    if (cycle.failures.length > 0) {
      return yield* Effect.die(
        `Polling failed: ${cycle.failures.map(({ errorTag, message }) => `${errorTag}: ${message}`).join("; ")}`,
      );
    }
    const claimed = cycle.submissions.find(
      (
        submission,
      ): submission is Extract<(typeof cycle.submissions)[number], { _tag: "Claimed" }> =>
        submission._tag === "Claimed",
    );
    if (claimed !== undefined) return claimed.runId;
    yield* Effect.sleep("1 second");
  }
  return yield* Effect.die("The changed issue did not produce a live agent Run");
});

const waitForTerminal = Effect.fn("agentIntegration.waitForTerminal")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
) {
  for (let poll = 0; poll < 600; poll += 1) {
    const snapshot = yield* engine.inspect(runId);
    if (["Succeeded", "Failed", "Canceled"].includes(snapshot.run.state._tag)) return snapshot;
    yield* Effect.sleep("1 second");
  }
  return yield* Effect.die(`Live agent Run ${runId} did not finish within ten minutes`);
});

describe("live agent loop", () => {
  it.live(
    "reads an issue and comments as the App bot with the Agent signature",
    () =>
      Effect.gen(function* () {
        const settings = yield* Effect.all({
          botLogin: Config.String("USINE_GITHUB_INTEGRATION_BOT_LOGIN"),
          childModel: Config.String("USINE_AGENT_INTEGRATION_CHILD_MODEL"),
          credentialsDirectory: Config.String("USINE_GITHUB_INTEGRATION_INSTANCE_DIRECTORY"),
          issueNumber: Config.schema(
            PositiveIntFromString,
            "USINE_GITHUB_INTEGRATION_ISSUE_NUMBER",
          ),
          repository: Config.String("USINE_GITHUB_INTEGRATION_REPO"),
        });
        const repository = RepositoryName.make(settings.repository);
        const uuid1 = yield* (yield* SecureRandom.SecureRandom).uuidV4();
        const marker = `usine live agent contract ${uuid1}`;
        const uuid2 = yield* (yield* SecureRandom.SecureRandom).uuidV4();
        const kick = `usine live agent kick ${uuid2}`;
        const instance = yield* makeInstance({
          childModel: ModelId.make(settings.childModel),
          issueNumber: settings.issueNumber,
          kick,
          marker,
          repository,
        });
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usine-live-agent-",
        });
        const runtimeDirectory = InstanceDirectory.make(directory);
        const credentialsDirectory = InstanceDirectory.make(settings.credentialsDirectory);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const context = yield* Scope.provide(
          Layer.build(runtimeLayer(credentialsDirectory, runtimeDirectory, instance)),
          scope,
        );
        const app = Context.get(context, GitHubApp);
        const engine = Context.get(context, RunEngine);
        const polling = Context.get(context, TestPolling);
        const api = repositoryApi(repository);
        const installationToken = yield* app.installationToken;
        const token = Redacted.value(installationToken.value);
        const listComments = () =>
          requestJson({
            expectedStatus: 200,
            schema: GitHubComments,
            token,
            url: `${api}/issues/${String(settings.issueNumber)}/comments?per_page=100`,
          });
        const removeTestComments = Effect.gen(function* () {
          const comments = yield* listComments();
          yield* Effect.forEach(
            comments.filter(
              ({ body }) => body?.includes(marker) === true || body?.includes(kick) === true,
            ),
            ({ id }) =>
              requestEmpty({
                expectedStatus: 204,
                method: "DELETE",
                token,
                url: `${api}/issues/comments/${String(id)}`,
              }),
            { concurrency: "unbounded", discard: true },
          );
        });
        yield* Effect.acquireUseRelease(
          Effect.undefined,
          () =>
            Effect.gen(function* () {
              yield* polling.poll(instance);
              yield* requestJson({
                body: { body: kick },
                expectedStatus: 201,
                method: "POST",
                schema: GitHubComment,
                token,
                url: `${api}/issues/${String(settings.issueNumber)}/comments`,
              });
              const runId = yield* waitForClaim(polling, instance);
              const snapshot = yield* waitForTerminal(engine, runId);
              assert.strictEqual(
                snapshot.run.state._tag,
                "Succeeded",
                `live Run ended ${snapshot.run.state._tag}: ${snapshot.attempts
                  .map((attempt) =>
                    Option.match(attempt.outcome, {
                      onNone: () => "open",
                      onSome: (outcome) =>
                        outcome._tag === "Failed"
                          ? `${outcome.failure._tag}: ${outcome.failure.message}`
                          : outcome._tag,
                    }),
                  )
                  .join("; ")}`,
              );
              const attempt = snapshot.attempts[0] ?? assert.fail("live Run recorded no Attempt");
              assert.strictEqual(attempt.brain.harness, "claude");
              assert.strictEqual(attempt.brain.model, settings.childModel);
              assert.strictEqual(attempt.brain.options.effort, "low");
              const payload = yield* Schema.decodeUnknownEffect(IssuePayload)(
                snapshot.event.payload,
              );
              const comments = (yield* listComments()).filter(
                ({ body }) => body?.includes(marker) === true,
              );
              assert.strictEqual(
                comments.length,
                1,
                "the child must post exactly one result comment",
              );
              const comment = comments[0] ?? assert.fail("missing live contract comment");
              assert.strictEqual(comment.user.login, settings.botLogin);
              assert(
                comment.body?.includes(`Issue title: ${payload.title}`),
                "the result comment must contain the CEL-interpolated issue title",
              );
              assert.match(comment.body ?? "", /— usine agent: live-contract-agent/u);
              const transcript = yield* engine.transcript(
                TranscriptAllQuery.make({ attemptId: attempt.id }),
              );
              assert(
                transcript.some(
                  ({ envelope }) =>
                    envelope.payload._tag === "SessionEvent" &&
                    envelope.payload.event.session._tag === "ChildSession",
                ),
                "the transcript must expose child session events one level deep",
              );
            }),
          () => removeTestComments,
        );
      }).pipe(
        Effect.provide([NodeServices.layer, NodeCrypto.layer]),
        Effect.scoped,
        Effect.provide(FetchHttpClient.layer),
      ),
    // The run spans a poll claim plus a full agent session; the terminal wait
    // inside the test caps it at ten minutes.
    720_000,
  );
});

class RequestFailed extends Schema.TaggedError<RequestFailed, { readonly Brand: unique symbol }>()(
  "RequestFailed",
  { cause: Schema.Defect() },
) {}

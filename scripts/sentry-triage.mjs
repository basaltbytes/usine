// Runs inside the scaffolded instance with its installed packages. The fake worker calls the
// server's tool bridge. Only GitHub, Sentry and the worker are fixtures.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { catalog } from "@usine/agents/harness";
import { configurationEntities } from "@usine/config/configuration";
import { retiredLoops } from "./node_modules/@usine/config/dist/configuration/upgrade.js";
import { CursorStore } from "@usine/engine/cursor";
import { manifestJson } from "@usine/plugin/manifest";
import { ConfigParser } from "@usine/config/parser";
import { LoadedInstance, referenceIndex } from "@usine/config/instance";
import { AgentFailure } from "@usine/core/attempt/failure";
import { FactoryEvents } from "@usine/engine/factory-events";
import { FactorySource } from "./node_modules/@usine/orchestrator/dist/factory/source.js";
import { OverviewReader } from "./node_modules/@usine/orchestrator/dist/operator/overview/overview.js";
import { BillingPools } from "@usine/core/agent/pool";
import { Issue, PullRequest, StepResult, StepCompletion } from "@usine/core/step/result";
import { EffectApplications, ToolCalls, LoopEffects } from "@usine/engine/effects";
import { layer as engineLayer, localSqliteLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { RunReader } from "@usine/engine/run-reader";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { triggerConditionLayer } from "./node_modules/@usine/orchestrator/dist/trigger-condition.js";
import { CiFixRecheck } from "./node_modules/@usine/orchestrator/dist/ci/fix-recheck.js";
import { AttemptTools } from "@usine/executor";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { GitHubFacts, PluginGitHub } from "@usine/github/plugin";
import {
  ChangedIssue,
  IssueSnapshot,
  RepositoryChanges,
  RepositoryLabelCatalog,
} from "@usine/github/polling";
import { configurationCodeHost } from "@usine/orchestrator/credentials";
import { PluginSettingsSource } from "@usine/orchestrator/plugins/host";
import { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import { PluginSettingsChecks } from "@usine/orchestrator/plugins/settings-check";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { PluginSupervisor, TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { webhookEndpoint } from "./node_modules/@usine/server/dist/webhooks.js";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import { DateTime, Effect, Layer, Option, Schedule, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import { loadPlugins } from "./node_modules/@usine/server/dist/plugins/loader.js";
import { declaredPlugins } from "./node_modules/@usine/server/dist/plugins/plugins.js";
import { CurrentInstance } from "./node_modules/@usine/orchestrator/dist/current-instance/current-instance.js";
import {
  HostServices,
  hostService,
} from "./node_modules/@usine/orchestrator/dist/plugins/host/services.js";
import { TriggerIntakes } from "./node_modules/@usine/orchestrator/dist/plugins/intake/intake.js";
import { SourceStatus } from "./node_modules/@usine/orchestrator/dist/plugins/source/status.js";
import { attemptToolsLayer } from "./node_modules/@usine/orchestrator/dist/tools.js";
import { GitHubTokenRecord } from "./node_modules/@usine/orchestrator/dist/github-client/token.js";
import { TaskReader } from "./node_modules/@usine/orchestrator/dist/operator/task/task.js";
import { WorkerStatus } from "./node_modules/@usine/orchestrator/dist/worker-status.js";

const directory = process.cwd();
const repository = "acme/api";
const yaml = `version: 2
repos:
  - name: acme/api
projects:
  - id: main
    name: Main
    repositories: [acme/api]
plugins:
  github: { poll_interval: 1 }
  echo:
    package: usine-plugin-echo
    secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
    greeting: hello
  sentry:
    package: "@usine/plugin-sentry"
    secrets: { token: SENTRY_AUTH_TOKEN, client_secret: SENTRY_CLIENT_SECRET }
    organization: acme
    projects: [api, web]
`;
writeFileSync("usine.yaml", yaml);
const loops = {
  triage: `trigger:
  on: sentry.issue
  if: 'item.project.slug == "api" && item.level in ["error", "fatal"] && item.status == "unresolved"'
repository: acme/api
tools:
  - sentry.get_event
  - use: sentry.archive
    with: { projects: [api] }
outcomes:
  real: { when: "You opened a GitHub issue" }
  noise: { when: "No change needed" }`,
  direct: `trigger: { on: sentry.issue, if: 'item.project.slug == "web"' }
repository: acme/api`,
  diagnose: `trigger: { on: usine.run, if: 'run.loop == "main/direct" || run.state == "Failed"' }`,
  escalate: `trigger: { on: usine.run, depth: 2, if: 'run.loop == "main/diagnose" && run.state == "Failed"' }`,
  alert: `trigger: { on: usine.need, if: 'kind == "RunFailureNeed"' }
repository: acme/api`,
  implement: `trigger: { on: github.issue, label: ready-for-agent }`,
};
const folder = "projects/main/loops";
mkdirSync(folder, { recursive: true });
const files = Object.entries(loops).map(([name, trigger]) => {
  const file = folder + "/" + name + ".md";
  const source = `---\n${trigger}\nagent: developer\n---\nInvestigate ${trigger.includes("usine.run") ? "{{ run.id }}" : trigger.includes("usine.need") ? "{{ kind }}" : "{{ item.title }}"}.\n`;
  writeFileSync(file, source);
  return { file, source };
});
const token = "fixture-token";
const secret = "fixture-client-secret";
const sentryIssues = new Map();
const updates = [];
const issueReads = [];
const http = HttpClient.make((request, url) =>
  Effect.sync(() => {
    assert.equal(request.headers.authorization, "Bearer " + token);
    const match =
      /^\/api\/0\/organizations\/acme\/issues\/(?:([0-9]+)\/(events\/latest\/)?)?$/u.exec(
        url.pathname,
      );
    assert(match, url.href);
    if (match[1]) issueReads.push(match[1]);
    const issue = sentryIssues.get(match[1]);
    if (request.method === "PUT") {
      const update = JSON.parse(new TextDecoder().decode(request.body.body));
      updates.push(update);
      Object.assign(issue, update);
    }
    const data = match[2]
      ? {
          exception: {
            values: [
              { type: "TypeError", stacktrace: { frames: [{ filename: "api.ts", lineno: 23 }] } },
            ],
          },
        }
      : match[1]
        ? issue
        : [...sentryIssues.values()].filter((item) => item.status === "unresolved");
    return HttpClientResponse.fromWeb(
      request,
      Response.json(data ?? {}, { status: data ? 200 : 404 }),
    );
  }),
);
const githubIssues = [];
const github = {
  kind: "personal",
  app: Option.none(),
  awaitBackoff: Effect.void,
  defer: () => Effect.void,
  polling: {
    labels: () =>
      Effect.succeed(RepositoryLabelCatalog.make({ labels: [], entityTag: Option.none() })),
    checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
    changes: (_, cursor) =>
      Effect.gen(function* () {
        const updatedAt = yield* DateTime.now;
        return RepositoryChanges.make({
          cursor,
          items: githubIssues.map(({ number }) => ChangedIssue.make({ number, updatedAt })),
          backlog: false,
          nextPollAt: Option.none(),
        });
      }),
    snapshot: (_, changed) =>
      Effect.sync(() => {
        const issue = githubIssues.find((value) => value.number === changed.number);
        assert(issue);
        const time = DateTime.formatIso(issue.at);
        return IssueSnapshot.make({
          contentHash: "a".repeat(64),
          payload: {
            number: issue.number,
            title: issue.title,
            body: "api.ts:23",
            url: issue.url.href,
            state: "OPEN",
            stateReason: null,
            createdAt: time,
            updatedAt: time,
            closedAt: null,
            author: { login: "triager" },
            issueType: null,
            milestone: null,
            labelEvents: {},
            labels: { totalCount: 1, nodes: [{ name: "ready-for-agent" }] },
            assignees: { totalCount: 0, nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
          },
        });
      }),
  },
};
const worker = (instance) =>
  Layer.effect(
    StepExecutor,
    Effect.gen(function* () {
      const bind = yield* AttemptTools;
      const lease = Effect.succeed({ worker: "local", kind: "local", release: Effect.void });
      return {
        workers: Effect.succeed(["local"]),
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        recover: () => Effect.succeed("found"),
        intervene: () => Effect.void,
        interrupt: () => Effect.void,
        occupy: () => lease,
        sweep: Effect.void,
        discard: () => Effect.void,
        reserve: () => lease,
        execute: (execution) =>
          Effect.gen(function* () {
            const { attempt, run, event } = execution;
            assert(!JSON.stringify(execution).includes(token));
            const result = (message, facts = [], outcome = Option.none()) =>
              StepCompletion.fromResult(StepResult.make({ message, facts, outcome }));
            if (run.loop === "main/diagnose" || run.loop === "main/escalate")
              return yield* AgentFailure.make({ message: "Diagnostic failed" });
            if (run.loop === "main/alert") return result("Alerted");
            if (run.loop === "main/implement") return result("Implemented");
            if (run.loop === "main/direct")
              return result("Opened PR", [
                PullRequest.make({
                  number: 413,
                  url: new URL("https://github.com/acme/api/pull/413"),
                }),
              ]);
            assert.equal(run.loop, "main/triage");
            const loop = instance.loops.find((loop) => loop.name === run.loop);
            const { tools } = yield* bind({
              tools: loop.tools,
              attemptId: attempt.id,
              toolBudget: 6,
              repository,
              toolStream: Option.some(loop.trigger.on),
              payload: event.payload,
            });
            if (event.payload.id === "1") {
              for (const id of ["3", "100"]) {
                const denied = yield* tools[1].call({ id }, Option.some("archive-" + id));
                assert(denied.isError);
              }
            }
            const trace = yield* tools[0].call({}, Option.some("read"));
            assert(!trace.isError, trace.text);
            assert.match(trace.text, /api\.ts/u);
            if (event.payload.id === "2") {
              const archive = yield* tools[1].call({}, Option.some("archive"));
              assert(!archive.isError, archive.text);
              return result("[usine:outcome noise]", [], Option.some("noise"));
            }
            const issue = Issue.make({
              number: 412,
              title: event.payload.title,
              at: yield* DateTime.now,
              url: new URL("https://github.com/acme/api/issues/412"),
            });
            githubIssues.push(issue);
            return result("[usine:outcome real]\n[usine:issue 412]", [issue], Option.some("real"));
          }),
      };
    }),
  );
const check = Effect.gen(function* () {
  const declared = yield* declaredPlugins(directory, Option.none());
  const contract = JSON.parse(
    readFileSync("node_modules/@usine/plugin/package.json", "utf8"),
  ).version;
  const loads = yield* loadPlugins({
    directory,
    declared,
    bundled: ["@usine/plugin-github"],
    server: new URL("./node_modules/@usine/server/dist/plugins/plugins.js", import.meta.url).href,
    contract,
    adapters: [],
    hostServices: hostServicePackages,
  });
  for (const load of loads) assert.equal(load._tag, "Loaded", load.reason);
  const echo = loads.find((load) => load.plugin.name === "echo").plugin;
  assert.deepEqual((yield* manifestJson(echo)).factoryEvents, ["run.closed"]);

  const registry = PluginRegistry.loaded.pipe(Layer.provideMerge(LoadedPlugins.layer(loads)));
  const parser = ConfigParser.layer.pipe(
    Layer.provideMerge(MarcbachmannCelLayer),
    Layer.provideMerge(registry),
  );
  const instance = yield* Effect.gen(function* () {
    const parser = yield* ConfigParser;
    const config = yield* parser.parseUsineYaml("usine.yaml", yaml);
    const agent = yield* parser.parseAgentFile(
      "agents/developer.md",
      readFileSync("agents/developer.md", "utf8"),
    );
    const loops = yield* Effect.forEach(files, ({ file, source }) =>
      parser.parseLoopFile(file, source),
    );
    const escalation = files.find(({ file }) => file.endsWith("escalate.md"));
    for (const limit of [5, 6]) {
      const settings = yield* parser.parseUsineYaml(
        "usine.yaml",
        yaml + "\nsettings: { max_factory_depth: " + limit + " }\n",
      );
      const draft = yield* parser.checkLoopDraft(
        escalation.file,
        { text: escalation.source.replace("depth: 2", "depth: 6") },
        Option.some(referenceIndex(settings, [agent])),
      );
      assert.deepEqual(
        draft.problems.flatMap((problem) => problem.details.map((detail) => detail.path)),
        limit === 5 ? [["trigger", "depth"]] : [],
      );
    }
    const instance = LoadedInstance.make({
      config,
      agents: [agent],
      loops,
      warnings: [],
      invalidAgents: [],
      quarantinedLoops: [],
    });
    const entities = configurationEntities(instance).map((entity) =>
      entity.key.kind === "settings"
        ? {
            ...entity,
            value: {
              ...entity.value,
              settings: { ...entity.value.settings, max_factory_depth: 1 },
            },
          }
        : entity,
    );
    assert.deepEqual(
      retiredLoops(entities, parser).quarantined.map((loop) => loop.entity.key.identifier),
      ["main/escalate"],
    );
    return instance;
  }).pipe(Effect.provide(parser));
  const current = Layer.succeed(CurrentInstance, {
    get: Effect.succeed(instance),
    changes: Stream.concat(Stream.make(instance), Stream.never),
  });
  const database = localSqliteLayer(directory + "/triage");
  const outbox = FactoryEvents.layer.pipe(Layer.provide(database));
  const sources = TriggerSources.layer.pipe(
    Layer.provide(Layer.merge(outbox, CursorStore.layer.pipe(Layer.provide(database)))),
    Layer.provideMerge(Layer.mergeAll(parser, SourceStatus.layer, SourceFailures.layer)),
  );
  const tools = attemptToolsLayer.pipe(
    Layer.provide(ToolCalls.layer.pipe(Layer.provide(database))),
    Layer.provide(sources),
  );
  const pools = Layer.succeed(BillingPools, catalog.pools);
  const engine = engineLayer(directory + "/triage", database).pipe(
    Layer.provide([
      pools,
      LoopEffects.none,
      worker(instance).pipe(Layer.provide(tools)),
      triggerConditionLayer.pipe(
        Layer.provide([
          sources,
          current,
          configurationCodeHost,
          ItemProjectionReader.layer.pipe(Layer.provide(database)),
          Layer.succeed(CiFixRecheck, { recheck: () => Effect.die("unexpected CI fix") }),
        ]),
      ),
    ]),
  );
  const host = HostServices.layer([
    hostService("github", PluginGitHub, github, {
      tag: GitHubFacts,
      compute: () => Effect.succeed({ kind: github.kind }),
    }),
  ]);
  const dependencies = Layer.mergeAll(
    engine,
    outbox,
    Layer.succeed(OverviewReader, {
      read: () => Effect.succeed({ needsYou: [], dismissedNeeds: [] }),
    }),
    sources,
    current,
    configurationCodeHost,
    pools,
    WorkerStatus.idle,
    host,
    Layer.succeed(HttpClient.HttpClient, http),
    PluginSettingsSource.configured.pipe(Layer.provide(current)),
  );
  const runtime = Layer.mergeAll(
    PluginSupervisor.layer,
    TaskReader.withOverview.pipe(Layer.provide(GitHubTokenRecord.idle)),
    FactorySource.layer,
  ).pipe(
    Layer.provide(TriggerIntakes.layer),
    Layer.provide(PluginSettingsChecks.layer),
    Layer.provideMerge(dependencies),
  );
  yield* Effect.gen(function* () {
    const supervisor = yield* PluginSupervisor;
    const reader = yield* RunReader;
    const sources = yield* TriggerSources;
    yield* Effect.forkScoped((yield* FactorySource).run);
    yield* Effect.forkScoped(supervisor.run);
    const poll = Schedule.spaced("100 millis");
    yield* sources.attached.pipe(
      Effect.repeat({
        schedule: poll,
        until: (set) => set.has("sentry") && set.has("github") && set.has("echo"),
      }),
    );
    const routes = webhookEndpoint({
      instances: yield* CurrentInstance,
      registry: yield* PluginRegistry,
      sources,
    });
    const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    const post = (body, headers) =>
      Effect.promise(() =>
        web.handler(
          new Request("https://usine.example/webhooks/sentry", { method: "POST", body, headers }),
        ),
      ).pipe(Effect.map(({ status }) => status));
    const outbox = yield* FactoryEvents;
    yield* outbox.reconcile([]);
    for (const id of ["100", "3", "1", "2"]) {
      const now = yield* DateTime.now;
      const seen = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      sentryIssues.set(id, {
        id,
        shortId: "API-" + id,
        title: "Exception " + id,
        culprit: "api.ts",
        level: "error",
        status: "unresolved",
        substatus: "new",
        project: {
          slug: id === "100" ? "other" : id === "3" ? "web" : "api",
          id: "4",
          name: "API",
          platform: "node",
        },
        permalink: "https://sentry.io/issues/" + id + "/",
        firstSeen: seen,
        lastSeen: seen,
        count: "1",
        userCount: 1,
      });
      if (id === "100") continue;
      const body = new TextEncoder().encode(JSON.stringify({ data: { issue: { id } } }));
      const headers = {
        "sentry-hook-resource": "issue",
        "sentry-hook-signature": createHmac("sha256", secret).update(body).digest("hex"),
      };
      assert.equal(yield* post(body, { ...headers, "sentry-hook-signature": "0".repeat(64) }), 401);
      assert.equal(yield* post(new Uint8Array([...body, 32]), headers), 401);
      assert.equal(yield* post(body, headers), 204);
      assert(!issueReads.includes(id), "The webhook must answer before reading the issue");
    }
    const closed = yield* outbox.after(0, ["run.closed"]).pipe(
      Effect.repeat({
        schedule: poll,
        until: (rows) => rows.some(({ event }) => event.depth === 3),
      }),
    );
    const failed = closed.filter(({ event }) => event.run.state === "Failed");
    assert.deepEqual(
      failed.map(({ event }) => [event.run.loop, event.depth]),
      [
        ["main/diagnose", 2],
        ["main/escalate", 3],
      ],
    );
    const direct = closed.find(({ event }) => event.run.loop === "main/direct");
    const need = {
      id: "failure",
      revision: "one",
      kind: "RunFailureNeed",
      need: { _tag: "RunFailureNeed" },
      run: Option.some(direct.event.run.id),
      subject: Option.none(),
    };
    yield* outbox.reconcile([need]);
    yield* outbox.reconcile([need]);
    const runs = yield* reader.list({ closedLimit: 10 }).pipe(
      Effect.repeat({
        schedule: poll,
        until: (runs) => runs.length >= 7 && runs.every((run) => Option.isSome(run.closedAt)),
      }),
    );
    assert.equal(runs.length, 7);
    const snapshots = yield* Effect.forEach(runs, (run) => reader.inspect(run.run.id));
    for (const snapshot of snapshots)
      assert.equal(
        snapshot.run.state._tag,
        ["main/diagnose", "main/escalate"].includes(snapshot.run.loop) ? "Failed" : "Succeeded",
        JSON.stringify(snapshot.attempts),
      );
    assert.equal(snapshots.filter((s) => s.run.loop === "main/alert").length, 1);
    assert.deepEqual(updates, [{ status: "ignored", substatus: "archived_until_escalating" }]);
    assert.equal(githubIssues.length, 1);
    const noise = snapshots.find((s) => s.event.payload.id === "2");
    assert.deepEqual(noise.step.result.value.facts, []);
    const records = yield* (yield* EffectApplications).history([noise.attempts[0].id]);
    assert.deepEqual(
      records.map((record) => record.effect),
      ["sentry.archive"],
    );
    assert.equal(
      snapshots.find((s) => s.event.payload.id === "3").step.result.value.facts[0]._tag,
      "PullRequest",
    );
    assert(snapshots.some((s) => s.run.loop === "main/implement"));
    const task = yield* (yield* TaskReader).read(instance, repository, 412);
    assert.equal(task.openedBy.runId, snapshots.find((s) => s.event.payload.id === "1").run.id);
    assert.equal(task.openedBy.item.label, "API-1 Exception 1");
    const counter = yield* (yield* CursorStore)
      .read("plugin:echo:closed-runs", Schema.Struct({ sequence: Schema.Int, count: Schema.Int }))
      .pipe(
        Effect.repeat({
          schedule: poll,
          until: (value) => Option.exists(value, (counter) => counter.count >= runs.length),
        }),
      );
    assert.equal(counter.value.count, runs.length);
    console.log(
      "ok      Sentry triage, issue origin, GitHub loop, archive, pull request, factory streams and echo listener",
    );
  }).pipe(Effect.scoped, Effect.provide(runtime));
});
await Effect.runPromise(
  check.pipe(Effect.timeout("60 seconds"), Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

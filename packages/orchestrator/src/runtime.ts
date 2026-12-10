import { loopLabelWriterLayer } from "./loop-labels.ts";
import { GitHubFiles } from "@usine/github/files";
import { GitHubBlobs } from "@usine/github/blobs";
import type { StepOutputStore } from "@usine/engine/step-outputs";
import type { LoopLabelWriter } from "@usine/engine/loop-labels";
import type { TriggerCondition } from "@usine/engine/trigger-condition";
import { GitHubChecks } from "@usine/github/checks";
import { GitHubCheckWriter } from "@usine/github/check-writer";
import { RunCheckRuns } from "@usine/engine/run-checks";
import { RunChecks } from "./run-checks.ts";
import { OutputRetention } from "./output-retention.ts";
import { CiMonitor } from "./ci/ci.ts";
import { CiFixRecheck } from "./ci/fix-recheck.ts";
import { WebhookHealth } from "./plugins/bundled/github/webhooks.ts";
import type { RunDatabase, TranscriptCodec } from "@usine/engine/database";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { BrainSpec } from "@usine/core/agent/brain";
import { harnessesLive } from "@usine/agents/harness/node";
import { installHttpDispatcher } from "@usine/agents/http-dispatcher";
import { NodeServices } from "@effect/platform-node";
import { ConfigParser } from "@usine/config/parser";
import type { StreamCatalog } from "@usine/config/stream";
import type { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { layer as durableAttemptRuntimeLayer } from "@usine/durable/live";
import {
  observationLayer as localObservationLayer,
  localSqliteLayer,
} from "@usine/engine/local-sqlite";
import { hostLoginLockLayer } from "@usine/executor";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import {
  type AppAuthenticationError,
  type AppCredentials,
  type AppId,
  type AppSlug,
  GitHubApp,
  GitHubCredentials,
} from "@usine/github/github-app";
import type { GitHubError, GitHubIdentity } from "@usine/github/identity";
import { appIdentityLayer } from "@usine/github/identity/app";
import { personalIdentityLayer, personalTokenLayer } from "@usine/github/identity/personal";
import { GitHubAccessInspector } from "@usine/github/diagnosis";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { GitHubMerges } from "@usine/github/merge";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { GitHubPolling } from "@usine/github/polling";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { gitHubCredentialLayer } from "./credentials.ts";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { GitHubAccess } from "./github-access/github-access.ts";
import { externalHttpClientLayer } from "./http-client.ts";
import {
  supervisorPlacementBeforeStartLayer,
  supervisorPlacementLayer,
} from "./supervisor-placement.ts";
import { supervisorSourcesLayer } from "./supervisor-sandbox.ts";
import { idleTriggersLayer } from "./idle-triggers.ts";
import { GitHubSourceAccess, gitHubPlugin } from "./plugins/bundled/github/plugin.ts";
import { GitHubBackoff } from "./github-client/backoff.ts";
import { gitHubHostServices, pluginGitHubLayer } from "./github-client/github-client.ts";
import { GitHubTokenRecord } from "./github-client/token.ts";
import { GitHubRest } from "@usine/github/rest";
import { GitHubPollReports } from "./plugins/bundled/github/reports.ts";
import { bundledSettingsLayer } from "./plugins/bundled/settings.ts";
import { HostServices } from "./plugins/host/services.ts";
import { TriggerIntakes } from "./plugins/intake/intake.ts";
import { PluginOperations } from "./plugins/operations/operations.ts";
import { PluginRegistry } from "./plugins/registry.ts";
import { PluginSettingsChecks } from "./plugins/settings-check/settings-check.ts";
import { PluginSupervisor, TriggerSources } from "./plugins/supervisor.ts";
import { SourceFailures } from "./plugins/source/failures.ts";
import { SourceStatus } from "./plugins/source/status.ts";
import { LabelReconciler } from "./label-reconciler.ts";
import { OperatorConfiguration } from "./operator/configuration/configuration.ts";
import { Operator, OperatorObservation } from "./operator/operator.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CiReconciler } from "./ci/reconciler.ts";
import { triggerConditionLayer } from "./trigger-condition.ts";
import { workerEngineLayer } from "./worker-engine.ts";

export { GitHubAppRequiredError } from "./worker-engine.ts";
import { sqliteWalkthroughReviewStoreLayer } from "./walkthrough-review/sqlite.ts";
import { WorkerStatus } from "./worker-status.ts";

/**
 * Provides the registry of the plugins that the server bundles, `github` and `schedule`, with the
 * catalog of their streams and the optional host services that `hostServices` lends. Fails with
 * `PluginLoadError` when the registry refuses a plugin.
 */
export const pluginRegistryLayer = <E, R>(hostServices: Layer.Layer<HostServices, E, R>) =>
  PluginRegistry.layer([gitHubPlugin, schedulePlugin]).pipe(Layer.provideMerge(hostServices));

/**
 * Provides the registry of the bundled plugins without optional host services, for an instance
 * that doesn't act on GitHub yet and the configuration's stream catalog.
 */
export const bundledPluginRegistry = pluginRegistryLayer(HostServices.none);

/**
 * Provides observation, configuration, and attention acknowledgements while trigger credentials
 * are unavailable. No worker runs attempts. Requires `CurrentInstance`.
 */
export const operatorObservationLayer = (
  instanceDirectory: InstanceDirectory,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec | SqlClient.SqlClient,
    EnginePersistenceError
  > = localSqliteLayer(instanceDirectory),
) =>
  Layer.mergeAll(
    OperatorObservation.layer,
    OperatorConfiguration.layer,
    Layer.effect(AttentionAcknowledgements, AttentionAcknowledgements),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        localObservationLayer(instanceDirectory, database),
        sqliteWalkthroughReviewStoreLayer.pipe(Layer.provide(database)),
        idleTriggersLayer,
        MarcbachmannCelLayer,
        bundledPluginRegistry,
        WorkerStatus.idle,
        supervisorPlacementBeforeStartLayer,
      ),
    ),
  );

/**
 * Provides the engine's reads and writes of Items: the trigger recheck of queued Events, which
 * reads an Item through the source of its stream and a CI fix's pull request from GitHub, and the
 * label changes and outcomes that Loops declare. Requires `CurrentInstance` and the sources.
 */
export const engineItemChecksLayer = <E, R>(
  github: Layer.Layer<GitHubIdentity | GitHubItemHistory | GitHubItemWriter | GitHubPolling, E, R>,
): Layer.Layer<
  LoopLabelWriter | TriggerCondition,
  E,
  CurrentInstance | StreamCatalog | TriggerSources | R
> =>
  Layer.mergeAll(
    loopLabelWriterLayer,
    triggerConditionLayer.pipe(
      Layer.provide(CiFixRecheck.layer),
      Layer.provide(MarcbachmannCelLayer),
    ),
  ).pipe(Layer.provide(github));

/**
 * Provides the instance's GitHub App and the inspector of its access from its credentials. Imports
 * the signing key when built, which can fail with `AppAuthenticationError`.
 */
export const gitHubAppLayer = (
  credentials: AppCredentials,
): Layer.Layer<GitHubApp | GitHubAccessInspector, AppAuthenticationError> =>
  Layer.mergeAll(GitHubApp.layer, GitHubAccessInspector.appLayer).pipe(
    Layer.provide(Layer.succeed(GitHubCredentials, credentials)),
    Layer.provide(externalHttpClientLayer),
    Layer.provide(NodeServices.layer),
  );

/**
 * Provides a personal identity: usine acts on GitHub as the account of the operator's token, from
 * `USINE_GITHUB_TOKEN` or `gh`. CI states leave out the check runs of `formerApps`. Building it
 * reads the token and its account, and fails when GitHub can't use the token.
 */
export const personalGitHubLayer = (
  formerApps: ReadonlyArray<AppSlug>,
): Layer.Layer<GitHubIdentity, GitHubError> =>
  personalIdentityLayer({ formerApps }).pipe(
    Layer.provide(personalTokenLayer),
    Layer.provide(externalHttpClientLayer),
    Layer.provide(NodeServices.layer),
  );

/** The instance's GitHub App, when the identity is the App. */
export interface RuntimeApp {
  readonly app: GitHubApp["Service"];
  /** The App's ID, which labels the instance's SSH containers and Cloudflare sandboxes. */
  readonly id: AppId;
  /** Checks what the App can reach, for the GitHub access entries of Needs attention. */
  readonly inspector: GitHubAccessInspector["Service"];
}

/** How a runtime acts on GitHub: its identity, and the App when the identity is the App. */
export interface RuntimeGitHub {
  readonly identity: Layer.Layer<GitHubIdentity>;
  /**
   * The App, for webhook delivery hints, the labels of SSH and Cloudflare Workers, and the access
   * check.
   */
  readonly app: Option.Option<RuntimeApp>;
}

/** Returns the GitHub of a runtime that acts as `runtimeApp.app`. */
export const appRuntimeGitHub = (runtimeApp: RuntimeApp): RuntimeGitHub => ({
  identity: appIdentityLayer.pipe(Layer.provide(Layer.succeed(GitHubApp, runtimeApp.app))),
  app: Option.some(runtimeApp),
});

/**
 * Provides the full Node composition for one factory: trigger streams, the durable engine, Worker
 * execution, and the operator surface, acting on GitHub as `github`. Requires `CurrentInstance`.
 * Installs the process-wide HTTP dispatcher before it builds anything else.
 */
export const runtimeLayer = (
  instanceDirectory: InstanceDirectory,
  instanceId: InstanceId,
  { identity: github, app }: RuntimeGitHub,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec | SqlClient.SqlClient,
    EnginePersistenceError
  > = localSqliteLayer(instanceDirectory),
  /** Builds the engine and its scheduler; the default picks the executor from the Workers. */
  workerEngine: typeof workerEngineLayer = workerEngineLayer,
) => {
  // Checks the App's access for Needs attention, once per runtime: polling hints it, the Operator
  // reads and runs it, and Attempt credentials and supervisor turns explain a repository that the
  // App can't use with it. A personal identity has no App to check, so its readers find it with
  // `Effect.serviceOption`, and nothing requires it.
  const githubAccess: Layer.Layer<never, never, CurrentInstance> = Option.match(app, {
    onNone: () => Layer.empty,
    onSome: ({ inspector }) =>
      GitHubAccess.layer.pipe(Layer.provide(Layer.succeed(GitHubAccessInspector, inspector))),
  });
  const credentials = gitHubCredentialLayer.pipe(
    Layer.provide(github),
    Layer.provide(githubAccess),
  );
  const polling = GitHubPolling.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
    Layer.provide(NodeServices.layer),
  );
  const itemHistory = GitHubItemHistory.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
  );
  const itemWriter = GitHubItemWriter.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
  );
  const labelWriter = GitHubLabelWriter.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
  );
  // The webhook delivery hints read the App; without one, the GitHub source logs why they're idle.
  const optionalApp = Option.match(app, {
    onNone: () => Layer.empty,
    onSome: ({ app: service }) => Layer.succeed(GitHubApp, service),
  });
  // The instance's GitHub identity as plugins borrow it: limited to the registered repositories,
  // with the instance's one backoff and the record of its token.
  const pluginGitHub = pluginGitHubLayer.pipe(
    Layer.provide(polling),
    Layer.provide(itemWriter),
    Layer.provide(labelWriter),
    Layer.provide(
      GitHubRest.layer.pipe(Layer.provide(github), Layer.provide(externalHttpClientLayer)),
    ),
    Layer.provide(github),
    Layer.provide(GitHubBackoff.layer),
    Layer.provide(GitHubTokenRecord.layer),
    Layer.provide(githubAccess),
    Layer.provide(optionalApp),
  );
  // The plugins that the server bundles, checked once, the catalog of their streams, and the
  // optional host services that the supervisor lends them.
  const registry = pluginRegistryLayer(gitHubHostServices.pipe(Layer.provide(pluginGitHub)));
  // The handlers of the sources that the supervisor runs, which the engine's recheck reads.
  const sources = TriggerSources.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, SourceFailures.layer, SourceStatus.layer)),
  );
  const itemChecks = engineItemChecksLayer(
    Layer.mergeAll(itemHistory, itemWriter, polling, github),
  ).pipe(Layer.provide(Layer.merge(registry, sources)));
  // One Claude login lock per Worker, or per machine of a provisioned Worker, shared by the
  // executor's preflight and the Attempts' Claude children.
  const attemptRuntime = durableAttemptRuntimeLayer.pipe(
    Layer.provideMerge(harnessesLive),
    Layer.provideMerge(hostLoginLockLayer),
    // The event-driven coordinator keeps its attempt journal in the runtime database.
    Layer.provide(database),
    Layer.provide(NodeServices.layer),
  );
  const engine = Layer.unwrap(
    Effect.gen(function* () {
      const startup = yield* (yield* CurrentInstance).get;
      return workerEngine(
        instanceDirectory,
        instanceId,
        startup.config,
        startup.agents.map(({ harness, model, effort }) =>
          BrainSpec.make({ harness, model, effort }),
        ),
        Option.map(app, ({ id }) => id),
        database,
      );
    }),
  ).pipe(
    Layer.provide(credentials),
    Layer.provide(github),
    Layer.provide(itemChecks),
    Layer.provide(sources),
    Layer.provide(attemptRuntime),
    Layer.provide(MarcbachmannCelLayer),
    Layer.provide(registry),
  );
  const files = GitHubFiles.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
  );
  // Walkthroughs read file versions by blob SHA; the cache keeps them across restarts.
  const blobs = GitHubBlobs.layer({ directory: `${instanceDirectory}/.usine/blobs` }).pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
    Layer.provide(NodeServices.layer),
  );
  const labelReconciler = LabelReconciler.layer.pipe(Layer.provide(labelWriter));
  const parser = ConfigParser.layer.pipe(
    Layer.provide(MarcbachmannCelLayer),
    Layer.provide(registry),
  );
  const dependencies = Layer.mergeAll(
    engine,
    itemWriter,
    labelReconciler,
    MarcbachmannCelLayer,
    registry,
    parser,
    polling,
    SourceFailures.layer,
    SourceStatus.layer,
    GitHubPollReports.layer,
    GitHubBackoff.layer,
    GitHubTokenRecord.layer,
  );
  // Where the GitHub and schedule triggers hand what they observe.
  const intakes = TriggerIntakes.layer.pipe(Layer.provide(dependencies));
  const ci = CiMonitor.layer.pipe(
    Layer.provide(dependencies),
    Layer.provide(github),
    Layer.provide(
      GitHubChecks.layer.pipe(Layer.provide(github), Layer.provide(externalHttpClientLayer)),
    ),
  );
  // The core's CI reconcile, which runs in its own fiber whether or not the github plugin runs.
  const ciReconciler = CiReconciler.layer.pipe(
    Layer.provide(ci),
    Layer.provide(dependencies),
    Layer.provide(githubAccess),
  );
  // Check runs of Loops that name one, posted with the App's shared token as each Run changes.
  const runChecks = RunChecks.layer.pipe(
    Layer.provide(dependencies),
    Layer.provide(RunCheckRuns.layer.pipe(Layer.provide(database))),
    Layer.provide(
      GitHubCheckWriter.layer.pipe(Layer.provide(github), Layer.provide(externalHttpClientLayer)),
    ),
    Layer.provide(github),
  );
  // Deletes the step output bodies of closed Items after `settings.output_retention_days`.
  const outputRetention = OutputRetention.layer.pipe(Layer.provide(dependencies));
  // The orchestrator's services that the bundled GitHub source keeps reading until #1644, and the
  // supervisor that builds and runs every plugin with its host services.
  const sourceAccess = GitHubSourceAccess.layer.pipe(
    Layer.provide(WebhookHealth.layer),
    Layer.provide(intakes),
    Layer.provide(dependencies),
    Layer.provide(ci),
    Layer.provide(github),
    Layer.provide(githubAccess),
    Layer.provide(optionalApp),
  );
  // The plugins' settings checks, which the supervisor runs before it builds a plugin's layer.
  const settingsChecks = PluginSettingsChecks.layer.pipe(
    Layer.provide(dependencies),
    Layer.provide(externalHttpClientLayer),
  );
  // The operations of the plugins that the supervisor runs, and of the core.
  const operations = PluginOperations.layer.pipe(
    Layer.provide(sources),
    Layer.provide(dependencies),
  );
  const triggers = Layer.merge(PluginSupervisor.layer, operations).pipe(
    Layer.provideMerge(sources),
    Layer.provideMerge(settingsChecks),
    Layer.provide(sourceAccess),
    Layer.provide(intakes),
    Layer.provide(dependencies),
    Layer.provide(bundledSettingsLayer),
    Layer.provide(externalHttpClientLayer),
  );
  // The attempts' harness runtimes and login locks, which supervisor turns on this host share.
  const harnesses = harnessesLive.pipe(Layer.provide(hostLoginLockLayer));
  // Supervisor turns run on this host or in a container; the view reports why they can't.
  const supervisorPlacement = supervisorPlacementLayer(instanceDirectory, instanceId).pipe(
    Layer.provide(harnesses),
    Layer.provide(NodeServices.layer),
  );
  const merges = GitHubMerges.layer.pipe(
    Layer.provide(github),
    Layer.provide(externalHttpClientLayer),
  );
  const services = Layer.mergeAll(
    Operator.layer,
    OperatorConfiguration.layer,
    Orchestrator.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        dependencies,
        triggers,
        ci,
        ciReconciler,
        itemHistory,
        github,
        merges,
        supervisorPlacement,
        githubAccess,
        sqliteWalkthroughReviewStoreLayer.pipe(Layer.provide(database)),
        optionalApp,
      ),
    ),
  );
  // Supervisor turns read the source with tokens from the GitHub identity.
  const supervisorSources = supervisorSourcesLayer(instanceDirectory).pipe(
    Layer.provide(github),
    Layer.provide(githubAccess),
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    dependencies,
    triggers,
    services,
    runChecks,
    outputRetention,
    github,
    files,
    blobs,
    githubAccess,
    supervisorPlacement,
    supervisorSources,
    harnesses,
  ).pipe(
    Layer.provideMerge(WebhookHealth.layer),
    Layer.provide(Layer.effectDiscard(installHttpDispatcher(instanceDirectory))),
  );
};

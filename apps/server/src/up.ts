import { SupervisorEvents } from "@usine/orchestrator/conversation/events";
import { sqliteEventJournalLayer } from "@usine/orchestrator/conversation/sqlite/events";
import { configurationCodeHost } from "@usine/orchestrator/credentials";
import { localUrl, offLoopback } from "./deployment.ts";
import { GitHubBlobs } from "@usine/github/blobs";
import { GitHubFiles } from "@usine/github/files";
import { ProviderTargets } from "./providers/targets.ts";
import { ProviderLogins } from "./providers/control.ts";
import { providerLoginRunnerLayer } from "./providers/runner.ts";
import type { StepOutputStore } from "@usine/engine/step-outputs";
import { changeBusLayer } from "@usine/core/changes";
import { catalog } from "@usine/agents/harness";
import { installHttpDispatcher } from "@usine/agents/http-dispatcher";
import { BillingPools } from "@usine/core/agent/pool";
import { type InstanceListener, instanceListener, listenForStartup } from "./listener.ts";
import { memberAccessLayer } from "./auth/access.ts";
import { Setup } from "./setup/control.ts";
import { webhookEndpoint } from "./webhooks.ts";
import { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { Authentication, authenticationLayer } from "./auth/authentication.ts";
import { enrollAtStart } from "./auth/enrollment.ts";
import { GitHubSignIn, githubSignInLayer } from "./auth/github.ts";
import { AuthStore } from "./auth/store.ts";
import { sqliteAuthLayer } from "./auth/sqlite.ts";
import { writeAdminToken } from "./auth/local.ts";
import type { AuthServices } from "./auth/http.ts";
import { FetchHttpClient, type HttpRouter } from "effect/http";
import { type Computers, computersLayer } from "@usine/orchestrator/computers";
import { sqliteComputerStoreLayer } from "@usine/orchestrator/computers/sqlite";
import {
  conversationsLayer,
  type Conversations,
  SupervisorHandover,
} from "@usine/orchestrator/conversation";
import { type Permissions, permissionsLayer } from "@usine/orchestrator/conversation/permissions";
import { sqlitePermissionStoreLayer } from "@usine/orchestrator/conversation/permissions/sqlite";
import { sqliteConversationStoreLayer } from "@usine/orchestrator/conversation/sqlite";
import type { OperatorToolCatalog } from "./mcp/tools.ts";
import { actingCallsLayer } from "./supervisor/acting.ts";
import { turnAccessLayer } from "./supervisor/turns.ts";
import type { SqlClient } from "effect/sql";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { GitHubPolling } from "@usine/github/polling";
import { ServerUpgrades, UpgradeError } from "./upgrade/control.ts";
import { systemUpgradePlatform } from "./upgrade/platform.ts";
import { localSqliteLayer, recordStoreVersion, SqliteReader } from "@usine/engine/local-sqlite";
import type { RunDatabase, TranscriptCodec } from "@usine/engine/database";
import { EnginePersistenceError } from "@usine/engine/engine";
import { configurationLayer, initializeConfiguration } from "./configuration/runtime.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory, type InstanceId } from "@usine/core/instance";
import type { ReleaseVersion } from "@usine/core/upgrade";
import { RunEngine, RunEngineShutdown } from "@usine/engine/engine";
import { RunReader } from "@usine/engine/run-reader";
import { GitHubIdentity } from "@usine/github/identity";
import { admitSoleMember, prepareGitHub, reportPersonalLoops } from "./github-identity.ts";
import { loadLocalCredentials, loadLocalSecrets } from "@usine/github/local-secrets";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import { Orchestrator } from "@usine/orchestrator/orchestrator";
import {
  gitHubAppLayer,
  personalGitHubLayer,
  operatorObservationLayer,
  runtimeLayer,
  configurationPluginRegistry,
} from "@usine/orchestrator/runtime";
import type { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { preparePlugins } from "./plugins/folder.ts";
import { logInstancePackages } from "./plugins/list.ts";
import { instancePluginsLayer } from "./plugins/plugins.ts";
import { WebUiUrl } from "@usine/orchestrator/run-checks";
import { type WorkerPreflightFailure, WorkerStatus } from "@usine/orchestrator/worker-status";
import {
  Cause,
  Console,
  Context,
  DateTime,
  Duration,
  Deferred,
  Effect,
  Layer,
  Option,
  Path,
  FileSystem,
  Schema,
  References,
  Result,
  Stream,
} from "effect";

import {
  CliUsageError,
  type UpCommand,
  gatewayRelease,
  openBrowser,
  packageVersion,
} from "./cli.ts";
import { serverLayer } from "./http.ts";
import { admitInstanceDirectory } from "./instance/admission.ts";
import { instanceIdOf } from "./instance/id.ts";
import { holdInstance } from "./instance/lock.ts";
import { backupBeforeMigration, backupBeforeRuntime } from "./instance/migration-backup.ts";
import { InstanceRecord, ProcessId, currentLaunch, instanceFiles } from "./instance/record.ts";
import { configuredLaunchdService, supervisingLaunchdService } from "./instance/launchd.ts";
import { currentSystemService } from "./instance/systemd.ts";
import { reloadOnHangup } from "./reload-signal.ts";
import { logUnhandledRejections } from "./unhandled-rejection.ts";
import { withGracefulShutdown } from "./shutdown.ts";
import { takeStopRequests } from "./input-requests.ts";
import { instanceHandover } from "./handover.ts";
import { leaveUnfinished } from "./instance/unfinished.ts";
import { usineCommand } from "./instance/usine-command.ts";
import { heldRuntime } from "./upgrade/hold.ts";
import { warnIfSystemSleeps } from "./system-sleep.ts";
import { tracingLayer } from "./tracing.ts";
import { monitorEventLoop } from "./event-loop.ts";

// Untraced: a span around a server that never returns would parent every request span.
const serve = Effect.fnUntraced(function* (options: {
  readonly auth: AuthServices;
  readonly setup: Setup["Service"];
  readonly providers: ProviderLogins["Service"];
  readonly operator: Operator["Service"];
  readonly webRoot: string | undefined;
  readonly url: string;
  readonly openSetupPage: boolean;
  readonly upgrades: ServerUpgrades["Service"];
  readonly configurationEditor: ConfigurationEditor["Service"];
  readonly catalog?: Layer.Layer<
    GitHubIdentity | GitHubPolling | GitHubFiles | GitHubBlobs | PluginOperations | PluginRegistry
  >;
  readonly webhooks?: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  readonly conversations?: Layer.Layer<
    Computers | Conversations | Permissions,
    never,
    HttpRouter.HttpRouter | OperatorToolCatalog
  >;
  readonly listener: InstanceListener;
  /** The Workers that failed their startup check, once every check has ended. */
  readonly unavailable?: Effect.Effect<ReadonlyArray<WorkerPreflightFailure>>;
}) {
  yield* Layer.build(
    serverLayer(
      Layer.succeed(Operator, options.operator),
      options.webRoot,
      options.listener,
      options.auth,
      Layer.mergeAll(
        options.catalog ?? Layer.empty,
        Layer.succeed(ServerUpgrades, options.upgrades),
        Layer.succeed(ProviderLogins, options.providers),
        Layer.succeed(ConfigurationEditor, options.configurationEditor),
      ),
      options.webhooks,
      options.setup,
      options.conversations,
    ),
  );
  yield* options.upgrades.polling.pipe(Effect.forkScoped);
  // Before the output, so that a start that can't write its record never says that usine runs.
  yield* options.listener.markAnswering;
  yield* Console.log(
    options.openSetupPage
      ? `usine is running in setup mode at ${options.url}`
      : `usine is running at ${options.url}`,
  );
  const signInLink = yield* process.stdout.isTTY
    ? Effect.asSome(options.auth.authentication.link)
    : Effect.succeedNone;
  yield* Console.log(
    Option.match(signInLink, {
      onNone: () =>
        `Run ${options.auth.authentication.signInLinkCommand} in the instance folder to sign in.`,
      onSome: (link) => `Sign in: ${link}`,
    }),
  );
  // A check takes up to a minute, and the server serves meanwhile.
  yield* (options.unavailable ?? Effect.succeed([])).pipe(
    Effect.flatMap(
      Effect.forEach(
        ({ worker, message }) =>
          Console.log(
            `Worker ${worker} is unavailable: ${message.replace(`worker "${worker}": `, "")}`,
          ),
        { discard: true },
      ),
    ),
    Effect.forkScoped,
  );
  yield* options.listener.started;
  if (
    Option.isSome(signInLink) &&
    options.openSetupPage &&
    Option.isSome(options.auth.authentication.uiUrl)
  ) {
    yield* openBrowser(signInLink.value).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("The setup page could not be opened automatically", {
          command: error.command,
          cause: error.cause,
          url: options.url,
        }),
      ),
      Effect.ignore,
    );
  }
  return yield* Effect.never;
});

/**
 * Serves setup mode if the GitHub App credentials are absent or, when `github.identity` is
 * `personal`, if usine can't use the operator's token; otherwise runs the factory. With a personal
 * identity, only its account can sign in.
 */
const start = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  instanceId: InstanceId,
  instances: CurrentInstance["Service"],
  webRoot: string | undefined,
  record: InstanceRecord,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec | SqlClient.SqlClient,
    EnginePersistenceError
  >,
  configurationEditor: ConfigurationEditor["Service"],
  auth: AuthServices,
  listener: InstanceListener,
  /** The plugins that the loader loaded, and the failures that plugins and their checks show. */
  plugins: Context.Context<LoadedPlugins | SourceFailures>,
) {
  const readerContext = yield* Layer.build(RunReader.layer.pipe(Layer.provide(database)));
  yield* leaveUnfinished(directory, record.pid).pipe(Effect.provideContext(readerContext));
  yield* reloadOnHangup(instances);
  const { config: initial } = yield* instances.get;
  const identity = initial.github.identity;
  const credentials = yield* loadLocalCredentials(directory).pipe(Effect.result);
  // The App identity needs its credentials, and a personal identity a token that usine can use;
  // until then, setup mode serves.
  const prepared = yield* prepareGitHub(identity, credentials, initial, {
    app: gitHubAppLayer,
    personal: personalGitHubLayer,
  });
  const setupContext = yield* Layer.build(
    Setup.layer(
      directory,
      Effect.map(instances.get, ({ config }) => config),
      auth,
      Result.isFailure(prepared) ? "setup" : "runtime",
      personalGitHubLayer([]),
    ).pipe(
      Layer.provide(Layer.succeed(ConfigurationEditor, configurationEditor)),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
    ),
  );
  const setup = Context.get(setupContext, Setup);
  const release = yield* gatewayRelease().pipe(
    Effect.catchTag("CliVersionError", (error) =>
      Effect.logWarning("Could not read the gateway release this server was published with", {
        cause: error.cause,
      }).pipe(Effect.as(Option.none<ReleaseVersion>())),
    ),
  );
  const providerContext = yield* Layer.build(
    ProviderLogins.layer.pipe(
      Layer.provide(
        ProviderTargets.layer(
          Effect.map(instances.get, ({ config }) => config.workers),
          release,
        ),
      ),
      Layer.provide(providerLoginRunnerLayer),
      Layer.provide(NodeServices.layer),
    ),
  );
  const providers = Context.get(providerContext, ProviderLogins);
  const url = localUrl(record.launch);
  if (Result.isFailure(prepared)) {
    if (Option.isNone(auth.authentication.uiUrl))
      yield* Effect.logWarning("Setup needs a web UI. Remove --no-web or set --ui-url.");
    const error = prepared.failure;
    yield* Effect.logWarning(
      identity === "personal"
        ? "usine can't use the token of the personal identity; setup mode serves and pollers are idle"
        : "GitHub App credentials are absent; pollers are idle",
      { errorTag: error._tag, message: error.message, instanceDirectory: directory },
    );
    const operatorContext = yield* Layer.build(
      Operator.setup(error._tag).pipe(
        Layer.provide(operatorObservationLayer(directory, database)),
        Layer.provide(Layer.succeed(CurrentInstance, instances)),
        Layer.provide(Layer.succeedContext(plugins)),
      ),
    );
    const upgradeContext = yield* Layer.build(
      ServerUpgrades.layer({
        running: record.version,
        settings: Effect.map(instances.get, ({ config }) => config.settings),
        platform: Result.fail(
          UpgradeError.make({
            message: "App upgrades are available after GitHub App setup is complete.",
          }),
        ),
        defer: () => Effect.void,
        drain: () => Effect.void,
        resume: Effect.void,
        attempts: Effect.succeedNone,
      }),
    );
    return yield* serve({
      setup,
      providers,
      auth,
      operator: Context.get(operatorContext, Operator),
      configurationEditor,
      webRoot,
      url,
      openSetupPage: true,
      listener,
      upgrades: Context.get(upgradeContext, ServerUpgrades),
    }).pipe(
      Effect.raceFirst(setup.changed),
      Effect.tap(() => Effect.logInfo("Activating the runtime that setup prepared")),
    );
  }

  const shutdown = yield* Deferred.make<void>();
  const handover = yield* instanceHandover({
    directory,
    pid: record.pid,
    attemptLimit: Effect.map(instances.get, ({ config }) =>
      Option.match(config.settings.maxAttemptMinutes, {
        onNone: () => Duration.infinity,
        onSome: Duration.minutes,
      }),
    ),
  });
  const startup = Effect.gen(function* () {
    const databaseContext = yield* Layer.build(database);
    // Before the instance answers, so that `usine up --detach` reports a backup that fails.
    yield* backupBeforeRuntime(directory, record.version).pipe(
      Effect.provideContext(databaseContext),
    );
    yield* listener.started;
    const { config } = yield* instances.get;
    const github = yield* prepared.success;
    // With a personal identity, the loops that the operator's token makes riskier are logged at
    // startup and after each reload.
    if (Option.isNone(github.app))
      yield* instances.changes.pipe(
        Stream.runForEach(({ loops }) => reportPersonalLoops(loops)),
        Effect.forkScoped,
      );
    const events = yield* Layer.build(
      SupervisorEvents.layer(({ member, credential }) =>
        auth.authentication.postingAccess(member.id, credential).pipe(
          Effect.map(({ permissions }) => permissions),
          Effect.catch((error) => {
            if (error.code === "usine.store_failed")
              return Effect.fail(
                EnginePersistenceError.make({
                  operation: error.data.operation,
                  cause: error,
                }),
              );
            return Effect.logInfo("Supervisor rule saver cannot use the saved credential", {
              member: member.id,
              reason: error.code,
            }).pipe(Effect.as([]));
          }),
        ),
      ).pipe(Layer.provide(sqliteEventJournalLayer), Layer.provide(database), Layer.orDie),
    );
    const runtime = runtimeLayer(directory, instanceId, github, database).pipe(
      Layer.provide(Layer.succeed(CurrentInstance, instances)),
      Layer.provide(Layer.succeedContext(plugins)),
    );
    const platform = yield* systemUpgradePlatform(directory, record);
    // While the upgrade helper can still roll back to the version before this one, nothing touches
    // an attempt or runs a turn, so that the earlier version finds them as it left them.
    const { context, released, turns } = yield* heldRuntime(record.version, platform, runtime).pipe(
      Effect.provideContext(events),
      Effect.provideService(RunEngineShutdown, shutdown),
    );
    // Each plugin's webhook is verified with the secret that its entry maps.
    const webhooks = webhookEndpoint({
      instances,
      registry: Context.get(context, PluginRegistry),
      sources: Context.get(context, TriggerSources),
    });
    // Sign-in follows the identity before `serve` installs any route.
    yield* admitSoleMember(Context.get(context, GitHubIdentity), config.operator).pipe(
      Effect.provideService(Authentication, auth.authentication),
    );
    const operator = Context.get(context, Operator);
    const orchestrator = Context.get(context, Orchestrator);
    const engine = Context.get(context, RunEngine);
    const upgradeContext = yield* Layer.build(
      ServerUpgrades.layer({
        running: record.version,
        settings: Effect.map(instances.get, ({ config }) => config.settings),
        platform: Result.fromOption(platform, () =>
          UpgradeError.make({
            message: "App upgrades require a global npm install managed by systemd or launchd.",
          }),
        ),
        defer: engine.deferForUpgrade,
        drain: engine.waitForUpgrade,
        resume: engine.cancelUpgrade,
        attempts: Effect.asSome(engine.attemptPhases),
      }),
    );
    const upgrades = Context.get(upgradeContext, ServerUpgrades);
    return {
      handover: handover.work(engine, turns),
      running: Effect.raceFirst(
        serve({
          setup,
          providers,
          auth,
          operator,
          configurationEditor,
          catalog: Layer.mergeAll(
            Layer.succeed(GitHubIdentity, Context.get(context, GitHubIdentity)),
            Layer.succeed(GitHubPolling, Context.get(context, GitHubPolling)),
            Layer.succeed(GitHubFiles, Context.get(context, GitHubFiles)),
            Layer.succeed(GitHubBlobs, Context.get(context, GitHubBlobs)),
            Layer.succeed(PluginOperations, Context.get(context, PluginOperations)),
            Layer.succeed(PluginRegistry, Context.get(context, PluginRegistry)),
          ),
          webRoot,
          url,
          openSetupPage: false,
          listener,
          webhooks,
          upgrades,
          unavailable: Context.get(context, WorkerStatus).startupFailures,
          // Turns run in the runtime's supervisor sandbox, with the access of their member; the
          // calls that members allow run with the access of those members.
          conversations: conversationsLayer.pipe(
            Layer.provideMerge(Layer.merge(permissionsLayer, computersLayer)),
            Layer.provide(Layer.merge(turnAccessLayer, actingCallsLayer)),
            Layer.provide(
              Layer.mergeAll(
                sqliteConversationStoreLayer,
                sqlitePermissionStoreLayer,
                sqliteComputerStoreLayer,
              ),
            ),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(context),
                Layer.succeedContext(events),
                Layer.succeed(SupervisorHandover, turns),
                Layer.succeed(Authentication, auth.authentication),
                Layer.succeed(ConfigurationEditor, configurationEditor),
                Layer.succeed(CurrentInstance, instances),
                database,
                NodeServices.layer,
                NodeCrypto.layer,
              ),
            ),
            Layer.orDie,
          ),
        }),
        released.pipe(
          Effect.andThen(orchestrator.run),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logFatal("Trigger streams stopped; shutting the server down", {
                  cause,
                }),
          ),
        ),
      ),
    };
  });
  return yield* withGracefulShutdown(startup, shutdown, handover.deadline);
});

const resolveWeb = Effect.fn("Server.resolveWeb")(function* (command: UpCommand, version: string) {
  if (command.noWeb) {
    yield* Effect.logInfo("This instance serves no web UI (--no-web).");
    return undefined;
  }
  const path = yield* Path.Path;
  if (Option.isNone(command.web)) {
    const packagePath = yield* path
      .fromFileUrl(new URL(import.meta.resolve("@usine/web/package.json")))
      .pipe(Effect.orDie);
    return path.resolve(path.dirname(packagePath), "dist");
  }
  const dir = command.web.value;
  const file = path.resolve(dir, "build.json");
  const fs = yield* FileSystem.FileSystem;
  const build = yield* fs.readFileString(file).pipe(
    Effect.flatMap(
      Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString }))),
    ),
    Effect.mapError(() =>
      CliUsageError.make({
        message: `Missing or invalid ${file}. Expected a web build for server ${version}.`,
      }),
    ),
  );
  if (build.version !== version)
    return yield* CliUsageError.make({
      message: `Web build ${build.version} in ${file} must match server ${version}.`,
    });
  return dir;
});
type Addresses = Pick<UpCommand, "origin" | "host" | "port" | "uiUrl" | "noWeb">;
export const serverOrigin = (command: Addresses) =>
  Option.getOrElse(command.origin, () => localUrl(command));
const webUi = (command: Addresses): Authentication["Service"]["uiUrl"] =>
  Option.isSome(command.uiUrl) || command.noWeb
    ? command.uiUrl
    : Option.some(serverOrigin(command));
export const provideWebUiUrl = (command: Addresses) =>
  Effect.provideService(
    WebUiUrl,
    Option.map(webUi(command), (value) => new URL(value)),
  );

export const up = (command: UpCommand) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        Layer.mergeAll(changeBusLayer, Layer.succeed(BillingPools)(catalog.pools)).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      return yield* Effect.gen(function* () {
        const { port, host } = command;
        const origin = serverOrigin(command);
        if (offLoopback(host) && origin.startsWith("http:"))
          yield* Effect.logWarning(
            "Serving HTTP off loopback with --allow-insecure-http. Use only on an encrypted network.",
            { host, origin },
          );
        if ((host === "0.0.0.0" || host === "::") && Option.isNone(command.origin))
          yield* Effect.logWarning(
            "The public API address uses loopback. For browsers on other machines, set --origin to an address they can reach.",
            { host, origin },
          );
        yield* monitorEventLoop;
        yield* logUnhandledRejections;
        const directory = InstanceDirectory.make(process.cwd());
        yield* admitInstanceDirectory(directory, command.allowVolatileInstance);
        const configuredService = yield* configuredLaunchdService;
        const launchdService = yield* supervisingLaunchdService(
          ProcessId.make(process.pid),
          configuredService,
        );
        const record = InstanceRecord.make({
          pid: ProcessId.make(process.pid),
          version: yield* packageVersion(),
          startedAt: yield* DateTime.now,
          launch: yield* currentLaunch(command),
          systemdUnit: yield* currentSystemService(),
          launchdService,
          answering: false,
        });
        const webRoot = yield* resolveWeb(command, record.version);
        // Acquired before any store opens and released after every store closes.
        const { markAnswering } = yield* holdInstance(directory, record);
        // After the listener that records the first signal, which tells the parent that it arrived.
        yield* takeStopRequests;
        // Installed for the process before anything is served, because setup mode also calls GitHub.
        yield* installHttpDispatcher(directory);
        const instanceId = yield* instanceIdOf(instanceFiles(directory));
        const startup = yield* listenForStartup(port, record.version, host);
        const listener = instanceListener(startup, markAnswering());
        if (process.platform === "darwin") yield* warnIfSystemSleeps();
        const migrated = yield* backupBeforeMigration(directory, record.version);
        const databaseContext = yield* Layer.build(localSqliteLayer(directory));
        if (migrated)
          yield* recordStoreVersion(record.version).pipe(Effect.provideContext(databaseContext));
        const database = Layer.succeedContext(databaseContext);
        // No other server runs here: this one holds the instance.
        yield* preparePlugins(directory);
        // The plugins load once, before the configuration that their manifests check.
        const pluginsContext = yield* Layer.build(
          Layer.merge(instancePluginsLayer(directory), SourceFailures.layer).pipe(
            Layer.provide(database),
          ),
        );
        const plugins = Layer.succeedContext(pluginsContext);
        yield* logInstancePackages(directory);
        // The catalogs of the loaded plugins' streams and settings, which the HTTP API reads.
        const registryContext = yield* Layer.build(
          configurationPluginRegistry.pipe(Layer.provide(plugins)),
        );
        const configurationContext = yield* Layer.build(
          configurationLayer.pipe(Layer.provide(database), Layer.provide(plugins)),
        );
        const initial = yield* initializeConfiguration(directory).pipe(
          Effect.provideContext(configurationContext),
        );
        const current = yield* Layer.build(
          CurrentInstance.layer(directory, initial.instance, initial.number).pipe(
            Layer.provide(Layer.succeedContext(configurationContext)),
          ),
        );
        const instances = Context.get(current, CurrentInstance);
        const editorContext = yield* Layer.build(
          ConfigurationEditor.layer.pipe(
            Layer.provide(configurationCodeHost),
            Layer.provide(ItemProjectionReader.layer.pipe(Layer.provide(database))),
            Layer.provide(MarcbachmannCelLayer),
            Layer.provide(Layer.succeedContext(registryContext)),
            Layer.provide(Layer.succeed(CurrentInstance, instances)),
            Layer.provide(Layer.succeedContext(configurationContext)),
          ),
        );
        const configurationEditor = Context.get(editorContext, ConfigurationEditor);
        const { config } = yield* instances.get;
        const authStoreContext = yield* Layer.build(sqliteAuthLayer.pipe(Layer.provide(database)));
        const localSecrets = loadLocalSecrets(directory).pipe(Effect.provideContext(services));
        const githubContext = yield* localSecrets.pipe(
          githubSignInLayer,
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const authDependencies = Layer.mergeAll(
          Layer.succeedContext(authStoreContext),
          Layer.succeedContext(githubContext),
        );
        const accessContext = yield* Layer.build(
          memberAccessLayer.pipe(
            Layer.provide(authDependencies),
            Layer.provide(Layer.succeedContext(configurationContext)),
            Layer.provide(database),
          ),
        );
        yield* enrollAtStart(config).pipe(
          Effect.provideContext(
            Context.merge(Context.merge(authStoreContext, githubContext), accessContext),
          ),
        );
        const localToken = yield* writeAdminToken(directory);
        const usine = yield* usineCommand(directory);
        const authContext = yield* Layer.build(
          authenticationLayer({
            origin,
            uiUrl: webUi(command),
            signInLinkCommand: usine("sign-in-link"),
            origins: config.auth.origins,
            localToken,
            trustedProxies: config.auth.trustedProxies,
          }).pipe(
            Layer.provide(authDependencies),
            Layer.provide(Layer.succeedContext(accessContext)),
          ),
        );
        const auth = {
          authentication: Context.get(authContext, Authentication),
          store: Context.get(authStoreContext, AuthStore),
          github: Context.get(githubContext, GitHubSignIn),
          sqliteReader: Context.get(databaseContext, SqliteReader),
        };
        // Built before the runtime, so the exporter flushes the runtime's last spans when it closes.
        const tracer = yield* config.tracing.pipe(tracingLayer, Layer.build);
        return yield* start(
          directory,
          instanceId,
          instances,
          webRoot,
          record,
          database,
          configurationEditor,
          auth,
          listener,
          pluginsContext,
        ).pipe(
          Effect.scoped,
          Effect.forever,
          Effect.provideService(CurrentInstance, instances),
          provideWebUiUrl(command),
          Effect.provideContext(tracer),
          Effect.provideContext(configurationContext),
          Effect.provideContext(registryContext),
        );
      }).pipe(Effect.provideContext(services));
    }),
  ).pipe(Effect.provideService(References.MinimumLogLevel, command.logLevel));

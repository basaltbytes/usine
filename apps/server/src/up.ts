import { GitHubBlobs } from "@usine/github/blobs";
import { GitHubFiles } from "@usine/github/files";
import { ProviderTargets } from "./providers/targets.ts";
import { ProviderLogins } from "./providers/control.ts";
import { providerLoginRunnerLayer } from "./providers/runner.ts";
import type { StepOutputStore } from "@usine/engine/step-outputs";
import { changeBusLayer } from "@usine/core/changes";
import { catalog } from "@usine/agents/harness";
import { BillingPools } from "@usine/core/agent/pool";
import { listenForStartup, type StartupListener } from "./listener.ts";
import { memberAccessLayer } from "./auth/access.ts";
import { Setup } from "./setup/control.ts";
import { webhookEndpoint } from "./webhooks.ts";
import { WebhookHealth } from "@usine/orchestrator/webhooks";
import { PollingTriggers } from "@usine/orchestrator/polling-triggers";
import { Authentication, authenticationLayer, seedOperator } from "./auth/authentication.ts";
import { GitHubSignIn, githubSignInLayer } from "./auth/github.ts";
import { AuthStore } from "./auth/store.ts";
import { sqliteAuthLayer } from "./auth/sqlite.ts";
import { writeAdminToken } from "./auth/local.ts";
import type { AuthServices } from "./auth/http.ts";
import { FetchHttpClient, type HttpRouter } from "effect/http";
import { conversationsLayer, type Conversations } from "@usine/orchestrator/conversation";
import { type Permissions, permissionsLayer } from "@usine/orchestrator/conversation/permissions";
import { sqlitePermissionStoreLayer } from "@usine/orchestrator/conversation/permissions/sqlite";
import { sqliteConversationStoreLayer } from "@usine/orchestrator/conversation/sqlite";
import { actingCallsLayer } from "./supervisor/acting.ts";
import { turnAccessLayer } from "./supervisor/turns.ts";
import type { SqlClient } from "effect/sql";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { GitHubPolling } from "@usine/github/polling";
import { ServerUpgrades, UpgradeError } from "./upgrade/control.ts";
import { systemUpgradePlatform } from "./upgrade/platform.ts";
import { localSqliteLayer, SqliteReader } from "@usine/engine/local-sqlite";
import type { RunDatabase, TranscriptCodec } from "@usine/engine/database";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { configurationLayer, initializeConfiguration } from "./configuration/runtime.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory, type InstanceId } from "@usine/core/instance";
import type { ReleaseVersion } from "@usine/core/upgrade";
import { RunEngine, RunEngineShutdown } from "@usine/engine/engine";
import {
  type AppCredentials,
  type AppSlug,
  GitHubApp,
  GitHubCredentials,
} from "@usine/github/github-app";
import { GitHubIdentity, type IdentityKind } from "@usine/github/identity";
import { GitHubIdentityError, identityKind, personalIdentityRefusal } from "./github-identity.ts";
import { loadLocalCredentials, loadLocalSecrets } from "@usine/github/local-secrets";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import { Orchestrator } from "@usine/orchestrator/orchestrator";
import {
  appGitHubLayer,
  personalGitHubLayer,
  operatorObservationLayer,
  runtimeLayer,
} from "@usine/orchestrator/runtime";
import { InstanceOrigin } from "@usine/orchestrator/run-checks";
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
  References,
  Result,
} from "effect";
import { UiOrigin } from "@usine/config/factory";
import { type Port, type UpCommand, gatewayRelease, openBrowser, packageVersion } from "./cli.ts";
import { serverLayer } from "./http.ts";
import { admitInstanceDirectory } from "./instance/admission.ts";
import { instanceIdOf } from "./instance/id.ts";
import { holdInstance } from "./instance/lock.ts";
import { InstanceRecord, ProcessId, currentLaunch, instanceFiles } from "./instance/record.ts";
import { configuredLaunchdService, supervisingLaunchdService } from "./instance/launchd.ts";
import { currentSystemService } from "./instance/systemd.ts";
import { reloadOnHangup } from "./reload-signal.ts";
import { withGracefulShutdown } from "./shutdown.ts";
import { warnIfSystemSleeps } from "./system-sleep.ts";
import { tracingLayer } from "./tracing.ts";
import { monitorEventLoop } from "./event-loop.ts";

// Untraced: a span around a server that never returns would parent every request span.
const serve = Effect.fnUntraced(function* (options: {
  readonly auth: AuthServices;
  readonly setup: Setup["Service"];
  readonly providers: ProviderLogins["Service"];
  readonly operator: Operator["Service"];
  readonly webRoot: string;
  readonly url: string;
  readonly openSetupPage: boolean;
  readonly upgrades: ServerUpgrades["Service"];
  readonly configurationEditor: ConfigurationEditor["Service"];
  readonly catalog?: Layer.Layer<GitHubIdentity | GitHubPolling | GitHubFiles | GitHubBlobs>;
  readonly webhooks?: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  readonly conversations?: Layer.Layer<Conversations | Permissions, never, HttpRouter.HttpRouter>;
  readonly listener: StartupListener;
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
      onNone: () => "Run usine sign-in-link in the instance folder to sign in.",
      onSome: (link) => `Sign in: ${link}`,
    }),
  );
  yield* options.listener.started;
  if (Option.isSome(signInLink) && options.openSetupPage) {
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
 * Returns the Apps whose check runs stay usine's own with a personal identity: the App of the
 * instance's credentials, when they're present and its installation answers within 20 seconds.
 */
const formerApps = Effect.fnUntraced(function* (credentials: Option.Option<AppCredentials>) {
  if (Option.isNone(credentials)) return [];
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const app = yield* Layer.build(
        appGitHubLayer.pipe(Layer.provide(Layer.succeed(GitHubCredentials, credentials.value))),
      );
      const { ownApps } = yield* Context.get(app, GitHubIdentity).checkRuns;
      return ownApps;
    }),
  ).pipe(
    Effect.timeout("20 seconds"),
    Effect.tapError((error) =>
      Effect.logWarning(
        "Could not read the former GitHub App; CI states include the check runs it posted",
        { errorTag: error._tag, message: error.message },
      ),
    ),
    Effect.orElseSucceed((): ReadonlyArray<AppSlug> => []),
  );
});

/**
 * Builds the runtime's GitHub identity: the App's, from its credentials, or with
 * `USINE_GITHUB_IDENTITY=personal`, the operator's own account. A personal identity fails startup
 * for a worker that isn't local, for webhook hints, and for a token that it can't use.
 */
const buildGitHub = Effect.fnUntraced(function* (
  identity: IdentityKind,
  credentials: Option.Option<AppCredentials>,
  instances: CurrentInstance["Service"],
) {
  if (identity === "app") {
    // `start` serves setup mode instead while the App's credentials are absent.
    if (Option.isNone(credentials))
      return yield* Effect.die("The App identity needs the App's credentials");
    const app: Context.Context<GitHubIdentity> = yield* Layer.build(
      appGitHubLayer.pipe(Layer.provideMerge(Layer.succeed(GitHubCredentials, credentials.value))),
    );
    return app;
  }
  const { config } = yield* instances.get;
  const refusal = personalIdentityRefusal(config);
  if (Option.isSome(refusal)) {
    yield* Effect.logError("Refused the personal GitHub identity", { message: refusal.value });
    return yield* GitHubIdentityError.make({ message: refusal.value });
  }
  const owned = yield* formerApps(credentials);
  const personal: Context.Context<GitHubIdentity> = yield* Layer.build(
    personalGitHubLayer(owned),
  ).pipe(
    Effect.tapError((error) =>
      Effect.logError("Could not act on GitHub with a personal identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) =>
      GitHubIdentityError.make({
        message:
          error._tag === "GitHubTokenUnavailableError"
            ? error.message
            : `Could not read the account of the personal GitHub token: ${error.message}`,
      }),
    ),
  );
  return personal;
});

/**
 * Serves setup mode if the GitHub App credentials are absent, unless the identity is personal;
 * otherwise runs the factory.
 */
const start = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  instanceId: InstanceId,
  instances: CurrentInstance["Service"],
  port: Port,
  record: InstanceRecord,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec | SqlClient.SqlClient,
    EnginePersistenceError
  >,
  configurationEditor: ConfigurationEditor["Service"],
  auth: AuthServices,
  listener: StartupListener,
) {
  yield* reloadOnHangup(instances);
  const identity = yield* identityKind;
  const credentials = yield* loadLocalCredentials(directory).pipe(Effect.result);
  const needsSetup = identity === "app" && Result.isFailure(credentials);
  const setupContext = yield* Layer.build(
    Setup.layer(
      directory,
      Effect.map(instances.get, ({ config }) => config.repos.length > 0),
      auth,
      needsSetup ? "setup" : "runtime",
    ).pipe(Layer.provide(NodeServices.layer), Layer.provide(FetchHttpClient.layer)),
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
  const path = yield* Path.Path;
  const modulePath = yield* path.fromFileUrl(new URL(import.meta.url)).pipe(Effect.orDie);
  const webRoot = path.resolve(path.dirname(modulePath), "web");
  const url = `http://127.0.0.1:${port}`;

  if (needsSetup && Result.isFailure(credentials)) {
    const error = credentials.failure;
    yield* Effect.logWarning("GitHub App credentials are absent; pollers are idle", {
      errorTag: error._tag,
      message: error.message,
      instanceDirectory: directory,
    });
    const operatorContext = yield* Layer.build(
      Operator.setup(error._tag).pipe(
        Layer.provide(operatorObservationLayer(directory, database)),
        Layer.provide(Layer.succeed(CurrentInstance, instances)),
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
        drain: () => Effect.void,
        resume: Effect.void,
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
      Effect.tap(() => Effect.logInfo("Activating saved GitHub App credentials")),
    );
  }

  const shutdown = yield* Deferred.make<void>();
  const startup = Effect.gen(function* () {
    yield* listener.started;
    const github = yield* buildGitHub(identity, Result.getSuccess(credentials), instances);
    const runtime = runtimeLayer(
      directory,
      instanceId,
      Layer.succeedContext(github),
      database,
    ).pipe(Layer.provide(Layer.succeed(CurrentInstance, instances)));
    const context = yield* Layer.build(runtime).pipe(
      Effect.provideService(RunEngineShutdown, shutdown),
    );
    // A personal identity has no App to receive webhook deliveries; polling still runs.
    const webhooks = yield* Option.match(Context.getOption(github, GitHubApp), {
      onNone: () => Effect.succeed(Layer.empty),
      onSome: (app) =>
        webhookEndpoint(
          instances,
          Context.get(context, PollingTriggers),
          Context.get(context, WebhookHealth),
          app,
        ),
    });
    const operator = Context.get(context, Operator);
    const orchestrator = Context.get(context, Orchestrator);
    const engine = Context.get(context, RunEngine);
    const platform = yield* systemUpgradePlatform(directory, record);
    const upgradeContext = yield* Layer.build(
      ServerUpgrades.layer({
        running: record.version,
        settings: Effect.map(instances.get, ({ config }) => config.settings),
        platform: Result.fromOption(platform, () =>
          UpgradeError.make({
            message: "App upgrades require a global npm install managed by systemd or launchd.",
          }),
        ),
        drain: engine.waitForUpgrade,
        resume: engine.cancelUpgrade,
      }),
    );
    const upgrades = Context.get(upgradeContext, ServerUpgrades);
    return {
      drain: engine.drain,
      running: Effect.raceFirst(
        serve({
          setup,
          providers,
          auth,
          operator,
          configurationEditor,
          catalog: Layer.mergeAll(
            Layer.succeed(GitHubIdentity, Context.get(github, GitHubIdentity)),
            Layer.succeed(GitHubPolling, Context.get(context, GitHubPolling)),
            Layer.succeed(GitHubFiles, Context.get(context, GitHubFiles)),
            Layer.succeed(GitHubBlobs, Context.get(context, GitHubBlobs)),
          ),
          webRoot,
          url,
          openSetupPage: false,
          listener,
          webhooks,
          upgrades,
          // Turns run in the runtime's supervisor sandbox, with the access of their member; the
          // calls that members allow run with the access of those members.
          conversations: conversationsLayer.pipe(
            Layer.provideMerge(permissionsLayer),
            Layer.provide(Layer.merge(turnAccessLayer, actingCallsLayer)),
            Layer.provide(Layer.merge(sqliteConversationStoreLayer, sqlitePermissionStoreLayer)),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(context),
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
        orchestrator.run.pipe(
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
  return yield* withGracefulShutdown(
    startup,
    shutdown,
    Effect.map(instances.get, ({ config }) =>
      Option.match(config.settings.maxAttemptMinutes, {
        onNone: () => Duration.infinity,
        onSome: Duration.minutes,
      }),
    ),
  );
});

/** Returns the origin of the instance's web UI: `origin` when set, else loopback on `port`. */
export const uiOrigin = (origin: Option.Option<UiOrigin>, port: number): UiOrigin =>
  Option.getOrElse(origin, () => UiOrigin.make(`http://127.0.0.1:${port}`));

/** Provides the origin of the web UI of `usine up`, where a check run's Details link opens. */
export const provideInstanceOrigin = ({ origin, port }: Pick<UpCommand, "origin" | "port">) =>
  Effect.provideService(InstanceOrigin, Option.some(new URL(uiOrigin(origin, port))));

export const up = (command: UpCommand) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        Layer.mergeAll(changeBusLayer, Layer.succeed(BillingPools)(catalog.pools)).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      return yield* Effect.gen(function* () {
        const { port, origin } = command;
        yield* monitorEventLoop;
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
        });
        // Acquired before any store opens and released after every store closes.
        yield* holdInstance(directory, record);
        const instanceId = yield* instanceIdOf(instanceFiles(directory));
        const listener = yield* listenForStartup(port, record.version);
        if (process.platform === "darwin") yield* warnIfSystemSleeps();
        const databaseContext = yield* Layer.build(localSqliteLayer(directory));
        const database = Layer.succeedContext(databaseContext);
        const configurationContext = yield* Layer.build(
          configurationLayer.pipe(Layer.provide(database)),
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
            Layer.provide(ItemProjectionReader.layer.pipe(Layer.provide(database))),
            Layer.provide(MarcbachmannCelLayer),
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
        yield* seedOperator(config.operator).pipe(
          Effect.provideContext(
            Context.merge(Context.merge(authStoreContext, githubContext), accessContext),
          ),
        );
        const localToken = yield* writeAdminToken(directory);
        const authContext = yield* Layer.build(
          authenticationLayer({
            origin: uiOrigin(origin, port),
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
          port,
          record,
          database,
          configurationEditor,
          auth,
          listener,
        ).pipe(
          Effect.scoped,
          Effect.forever,
          Effect.provideService(CurrentInstance, instances),
          provideInstanceOrigin(command),
          Effect.provideContext(tracer),
          Effect.provideContext(configurationContext),
        );
      }).pipe(Effect.provideContext(services));
    }),
  ).pipe(Effect.provideService(References.MinimumLogLevel, command.logLevel));

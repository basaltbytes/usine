import type { SshCommand } from "@usine/agents/child-host";
import { admitBrain, AdmissionContext, catalog, codingAgent } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import { CreateSandbox, type SandboxName, sandboxName } from "@usine/cloudflare";
import { harnessEnvironment, SANDBOX_HOME } from "@usine/cloudflare/harness";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import { AttemptId } from "@usine/core/attempt";
import type { AttemptRecovery } from "@usine/core/attempt/salvage";
import type { LoopPermissions } from "@usine/core/loop";
import { type RepositoryName, safeSegment } from "@usine/core/repository";
import type { WriterAccount, GatewayCredentialKind, WorkerName } from "@usine/core/worker";
import type { AttemptRuntime } from "@usine/durable/attempt-runtime";
import {
  Array as Arr,
  Cache,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
} from "effect";
import type { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { fileURLToPath } from "node:url";
import {
  type AttemptPlace,
  checkoutLifecycleFor,
  type CheckoutAccess,
  linkedWorktreeCheckout,
  linkedWorktreeForm,
  type PlaceCommands,
  type PreparationAccess,
  type RecoveredPlace,
} from "../checkout/checkout.ts";
import { type CommandResult, unreachableHost } from "../child-command.ts";
import { commitIdentity } from "../child-environment.ts";
import {
  type CheckoutRequest,
  CodeHost,
  Executor,
  type ExecutorError,
  type ExecutorOperation,
  ExecutorOperationError,
  fullPreflight,
  type PreflightImage,
  logPreflightFailure,
  WorkerCapabilityError,
} from "../executor.ts";
import { agentsHarnessProbe, verifyHarnessReadiness } from "../harness-preflight.ts";
import { cacheDirectoryName, CheckoutDisposition } from "../provision.ts";
import { redactedValues, remoteCommandsFor, sendingShell } from "../remote/commands.ts";
import { renewableCredential } from "../renewable-credential.ts";
import type { SandboxRequestError } from "./client.ts";
import { CloudflareWorkers, cloudflareWorkersFor, type CloudflareWorker } from "./workers.ts";
import { credentialsFor, listingCredentials, noCredentials } from "./credentials.ts";
import type { CloudflareExecutorOptions, CloudflareWorkerAddress } from "./model.ts";

/** The sandbox directory with the cached clone under `repos` and the checkout under `attempts`. */
const WORKSPACE = `${SANDBOX_HOME}/workspace`;

/** The Attempt ID of the sandbox that preflight starts to check the image's harnesses. */
const PREFLIGHT_ATTEMPT = AttemptId.make("preflight");

/** The sandbox shell under this Node.js, next to this module in the built package. */
const DEFAULT_SHELL: SshCommand = {
  command: process.execPath,
  args: [fileURLToPath(new URL("shell/shell.js", import.meta.url))],
};

/** A script that writes `$2` to the file `$1`, creating its directory, and makes it executable. */
const WRITE_EXECUTABLE_SCRIPT = String.raw`
set -e
mkdir -p "$(dirname "$1")"
printf '%s' "$2" > "$1"
chmod 755 "$1"
`.trim();

/** The sandbox paths of one Attempt's checkout. */
const layoutFor = (repository: RepositoryName, attemptId: AttemptId) => {
  const cache = `${WORKSPACE}/repos/${cacheDirectoryName(repository)}`;
  return {
    cache,
    staging: `${cache}.cloning`,
    worktree: `${WORKSPACE}/attempts/${safeSegment(attemptId)}`,
  } as const;
};

/** The Attempt that a sandbox is for. */
interface SandboxAttempt {
  readonly attemptId: AttemptId;
  readonly worker: WorkerName;
  readonly repository: RepositoryName;
  readonly permissions: LoopPermissions;
}

const operationError =
  (operation: ExecutorOperation) =>
  (error: SandboxRequestError): ExecutorOperationError =>
    ExecutorOperationError.make({ operation, message: error.message, cause: error });

/** Returns why `address` can't run `brain`, or `None` if it can. */
const brainGap = (
  address: CloudflareWorkerAddress,
  brain: BrainSpec,
): Option.Option<WorkerCapabilityError> => {
  const admitted = admitBrain(
    catalog,
    codingAgent,
    brain,
    AdmissionContext.make({ placement: "sandbox", credential: "api-key" }),
  );
  if (Result.isFailure(admitted))
    return Option.some(
      WorkerCapabilityError.make({
        worker: address.name,
        capability: "toolchain",
        message: admitted.failure.message,
        cause: admitted.failure,
      }),
    );
  return Option.match(
    Option.flatMap(catalog.get(brain.harness), (descriptor) =>
      Option.map(descriptor.worker.credential, (credential) => ({ descriptor, credential })),
    ),
    {
      onNone: () =>
        Option.some(
          WorkerCapabilityError.make({
            worker: address.name,
            capability: "toolchain",
            message: `No worker credential descriptor for harness "${brain.harness}"`,
            cause: new Error(`unsupported harness ${brain.harness}`),
          }),
        ),
      onSome: ({ descriptor }) =>
        descriptor.providers.some(({ id }) => address.providers.some((key) => key.provider === id))
          ? Option.none()
          : Option.some(
              WorkerCapabilityError.make({
                worker: address.name,
                capability: "harness-login",
                message: `${descriptor.label} needs an ${descriptor.providers.map(({ label }) => label).join(" or ")} API key on cloudflare worker "${address.name}", which holds no harness login. Add ${descriptor.providers.map(({ id }) => id).join(" or ")} to the worker's llm_providers with its api_key_env.`,
                cause: new Error(`no ${descriptor.providers.map(({ id }) => id).join(" or ")} key`),
              }),
            ),
    },
  );
};

/** The message of the `InfraFailure` of an Attempt whose sandbox the platform stops. */
const DRAIN_MESSAGE =
  "Cloudflare is stopping the attempt's sandbox, whose disk a new container won't have; the attempt salvaged its checkout, and the next attempt resumes from the salvage";

const makeCloudflareExecutor = (options: CloudflareExecutorOptions) =>
  Effect.gen(function* () {
    const commands = yield* remoteCommandsFor;
    const codeHost = yield* CodeHost;
    const harnesses = yield* Harnesses;
    const lifecycle = yield* checkoutLifecycleFor({
      spanPrefix: "CloudflareExecutor",
      label: "cloudflare",
      interruptGrace: options.interruptGrace ?? "10 seconds",
    });
    const shell = options.shell ?? DEFAULT_SHELL;
    const drainPollInterval = options.drainPollInterval ?? "30 seconds";

    const { workerFor, attemptWorkerFor, membership } = yield* cloudflareWorkersFor(options, shell);

    const lastIssued = yield* Ref.make(DateTime.makeUnsafe(0));
    /**
     * Returns the time to put on new sandbox credentials: now, or a millisecond after the last
     * ones if the clock reads earlier. A sandbox refuses credentials older than the ones it holds,
     * so this keeps a revocation later than the renewals before it.
     */
    const issueTime = Effect.gen(function* () {
      const now = yield* DateTime.now;
      return yield* Ref.modify(lastIssued, (last) => {
        const issued = DateTime.max(now, DateTime.add(last, { milliseconds: 1 }));
        return [issued, issued] as const;
      });
    });

    /** The sandboxes this process uses now; orphan reconciliation never destroys them. */
    const active = new Set<SandboxName>();
    const claim = (name: SandboxName) =>
      Effect.acquireRelease(
        Effect.sync(() => active.add(name)),
        () => Effect.sync(() => active.delete(name)),
      );

    /** Returns the variables that point git, gh, and the harnesses at the sandbox's outbound handlers. */
    const sandboxEnvironment = (
      worker: CloudflareWorker,
      harness: Option.Option<Harness> = Option.none(),
    ) => harnessEnvironment(worker.providers, harness);

    /** Revokes the credentials of the sandbox `name`, and logs a failure. */
    const revokeCredentials = (
      worker: CloudflareWorker,
      name: SandboxName,
      fields: Readonly<Record<string, string>>,
      remains: string,
    ) =>
      issueTime.pipe(
        Effect.flatMap((issuedAt) => worker.client.credentials(name, noCredentials(issuedAt))),
        Effect.tap(() => Effect.logInfo("Revoked the sandbox's credentials", fields)),
        Effect.tapError((error) =>
          Effect.logError(`Could not revoke the sandbox's credentials; ${remains}`, {
            ...fields,
            message: error.message,
          }),
        ),
        Effect.ignore,
      );

    /**
     * Gives the sandbox `name` the key of the provider of `brain`'s model until the scope closes, and
     * returns its shell with the environment of the Attempt's sessions. The sandbox can't reach
     * GitHub or another provider. Returns `None`, with the reason logged, if the grant fails.
     */
    const acquireModelHost = Effect.fn("CloudflareExecutor.acquireModelHost")(function* (
      worker: CloudflareWorker,
      name: SandboxName,
      brain: BrainSpec,
    ) {
      const fields = { worker: worker.address.name, sandbox: name, harness: brain.harness };
      yield* Effect.annotateCurrentSpan(fields);
      const issuedAt = yield* issueTime;
      const credentials = listingCredentials(worker.address, brain, issuedAt);
      if (Option.isNone(credentials)) {
        yield* Effect.logInfo(
          "The Worker has no key for the provider of a harness's model list; the preflight reads none",
          { ...fields, model: brain.model },
        );
        return Option.none();
      }
      // Registered first, because a request that fails here can still reach the sandbox.
      yield* Effect.addFinalizer(() =>
        revokeCredentials(worker, name, fields, "the preflight destroys the sandbox next"),
      );
      const granted = yield* worker.client.credentials(name, credentials.value).pipe(
        Effect.tapError((error) =>
          Effect.logInfo(
            "Could not grant the credential for a harness's model list; the preflight reads none",
            { ...fields, message: error.message },
          ),
        ),
        Effect.option,
      );
      if (Option.isNone(granted)) return Option.none();
      yield* Effect.logInfo("Granted the sandbox the key of one provider for its model list", {
        ...fields,
        providers: credentials.value.providers.map(({ provider }) => provider).join(","),
      });
      return Option.some(
        sendingShell(
          worker.shellFor(name),
          redactedValues(sandboxEnvironment(worker, Option.some(brain.harness))),
        ),
      );
    });

    /**
     * Returns the probe of a brain in the sandbox `name`. Only the model list gets a credential.
     */
    const sandboxProbe = (worker: CloudflareWorker, name: SandboxName) => {
      const shell = worker.shellFor(name);
      return agentsHarnessProbe(
        harnesses,
        shell,
        {},
        {
          credential: "api-key",
          placement: "sandbox",
          modelHost: (brain) => acquireModelHost(worker, name, brain),
        },
      );
    };

    /** Returns the credential kind the outbound handlers inject for `harness`. */
    const gatewayCredential = (
      worker: CloudflareWorker,
      harness: Harness,
    ): Option.Option<GatewayCredentialKind> =>
      Option.flatMap(
        Option.filter(catalog.get(harness), (descriptor) =>
          Option.isSome(descriptor.worker.credential),
        ),
        ({ providers }) =>
          providers.some(({ id }) => worker.providers.some((held) => held === id))
            ? Option.some("api-key" as const)
            : Option.none(),
      );

    const destroySandbox = Effect.fn("CloudflareExecutor.destroySandbox")(function* (
      worker: CloudflareWorker,
      name: SandboxName,
      reason: string,
    ) {
      yield* Effect.annotateCurrentSpan({ worker: worker.address.name, sandbox: name });
      const { destroyed } = yield* worker.client
        .destroy(name)
        .pipe(Effect.mapError(operationError("cleanup")));
      yield* Effect.logInfo(destroyed ? "Destroyed the sandbox" : "The sandbox was already gone", {
        worker: worker.address.name,
        sandbox: name,
        reason,
      });
    });

    /**
     * Holds the sandbox, whose checkout stays, so that the Worker keeps its container running
     * until usine reconciles or destroys it. Logs a failure, after which the container stops two
     * hours after the sandbox's last request.
     */
    const holdSandbox = Effect.fn("CloudflareExecutor.holdSandbox")(function* (
      worker: CloudflareWorker,
      name: SandboxName,
      reason: string,
    ) {
      const fields = { worker: worker.address.name, sandbox: name, reason };
      yield* Effect.annotateCurrentSpan(fields);
      yield* worker.client.hold(name).pipe(
        Effect.tap(() =>
          Effect.logInfo("Holding the sandbox until usine reconciles or destroys it", fields),
        ),
        Effect.tapError((error) =>
          Effect.logError(
            "Could not hold the sandbox; its container and checkout stop two hours after its last request",
            { ...fields, message: error.message },
          ),
        ),
        Effect.ignore,
      );
    });

    /**
     * Returns whether the platform is stopping the sandbox's container. Logs a failed request and
     * returns false, so the next poll asks again.
     */
    const isDraining = Effect.fn("CloudflareExecutor.isDraining")(function* (
      worker: CloudflareWorker,
      name: SandboxName,
    ) {
      yield* Effect.annotateCurrentSpan({ worker: worker.address.name, sandbox: name });
      return yield* worker.client.get(name).pipe(
        Effect.map(Option.exists(({ draining }) => draining)),
        Effect.tapError((error) =>
          Effect.logWarning("Could not ask whether the sandbox is draining; asking again", {
            worker: worker.address.name,
            sandbox: name,
            message: error.message,
          }),
        ),
        Effect.orElseSucceed(() => false),
      );
    });

    /**
     * Asks every `drainPollInterval` whether the platform is stopping the Attempt's sandbox, and
     * drains the Attempt when it is: the Attempt fails with a retryable `InfraFailure`, and its
     * release salvages the checkout within the platform's 15 minutes.
     */
    const watchDrain = (worker: CloudflareWorker, name: SandboxName, attemptId: AttemptId) =>
      Effect.sleep(drainPollInterval).pipe(
        Effect.andThen(isDraining(worker, name)),
        Effect.repeat({ until: (draining) => draining }),
        Effect.andThen(lifecycle.drain(attemptId, DRAIN_MESSAGE)),
        Effect.tapError((error) =>
          Effect.logError("Could not drain the Attempt whose sandbox the platform stops", {
            attemptId,
            worker: worker.address.name,
            sandbox: name,
            message: error.message,
          }),
        ),
        Effect.ignore,
      );

    /** Stops every command that still runs in the sandbox, which reads its process files. */
    const stopCommands = Effect.fn("CloudflareExecutor.stopCommands")(function* (
      operation: ExecutorOperation,
      worker: CloudflareWorker,
      name: SandboxName,
    ) {
      yield* Effect.annotateCurrentSpan({ worker: worker.address.name, sandbox: name });
      const { stopped } = yield* worker.client
        .stop(name)
        .pipe(Effect.mapError(operationError(operation)));
      yield* Effect.logInfo("Confirmed no command of the Attempt runs in its sandbox", {
        worker: worker.address.name,
        sandbox: name,
        stopped,
      });
    });

    /**
     * Returns whether `path` exists in the sandbox; it doesn't if the sandbox no longer runs. If
     * the sandbox shell can't reach the sandbox, asks the Worker whether it runs.
     */
    const exists = Effect.fn("CloudflareExecutor.exists")(function* (
      operation: ExecutorOperation,
      worker: CloudflareWorker,
      name: SandboxName,
      path: string,
    ) {
      yield* Effect.annotateCurrentSpan({ worker: worker.address.name, sandbox: name, path });
      const inspected = yield* commands
        .inspect(operation, worker.shellFor(name), "test", ["-e", path])
        .pipe(
          Effect.asSome,
          Effect.catchIf(unreachableHost, (error) =>
            Effect.gen(function* () {
              const summary = yield* worker.client
                .get(name)
                .pipe(Effect.mapError(operationError(operation)));
              if (Option.exists(summary, ({ running }) => running)) return yield* error;
              // A sandbox that no longer runs has lost its disk, and its shell can't reach it.
              yield* Effect.logInfo("The sandbox no longer runs, so its files are gone", {
                worker: worker.address.name,
                sandbox: name,
                path,
              });
              return Option.none<CommandResult>();
            }),
          ),
        );
      if (Option.isNone(inspected)) return false;
      const { exitCode, stderr } = inspected.value;
      if (exitCode === 0) return true;
      if (exitCode === 1) return false;
      return yield* ExecutorOperationError.make({
        operation,
        message: `Can't inspect sandbox ${name}`,
        cause: new Error(stderr.trim() || `test exited with ${String(exitCode)}`),
      });
    });

    /**
     * Creates the sandbox `name` for `attempt` from the Worker's image without credentials, so
     * that it reaches neither GitHub nor a provider until `acquireSandbox` grants credentials.
     */
    const createSandbox = Effect.fn("CloudflareExecutor.createSandbox")(function* (
      operation: "preflight" | "prepare",
      worker: CloudflareWorker,
      name: SandboxName,
      attempt: AttemptId,
    ) {
      const fields = {
        worker: worker.address.name,
        sandbox: name,
        attemptId: attempt,
        image: worker.address.image,
        instanceType: worker.address.instanceType,
      };
      yield* Effect.annotateCurrentSpan(fields);
      const issuedAt = yield* issueTime;
      yield* worker.client
        .create(
          name,
          CreateSandbox.make({
            owner: worker.owner,
            attempt,
            image: worker.address.image,
            instanceType: worker.address.instanceType,
            credentials: noCredentials(issuedAt),
          }),
        )
        .pipe(Effect.mapError(operationError(operation)));
      yield* Effect.logInfo("Created the sandbox without credentials", fields);
    });

    /**
     * Gives the Attempt's existing sandbox a new installation token and the provider keys, and
     * publishes a new token before each expiry until the caller's scope closes. Then revokes the
     * sandbox's credentials, before the caller holds or destroys the sandbox, so a sandbox that
     * stays, or whose destroy fails, holds none.
     */
    const acquireSandbox = Effect.fn("CloudflareExecutor.acquireSandbox")(function* (
      worker: CloudflareWorker,
      name: SandboxName,
      attemptId: AttemptId,
      repository: RepositoryName,
      permissions: LoopPermissions,
      operation: ExecutorOperation,
    ) {
      const fields = { worker: worker.address.name, sandbox: name, attemptId, repository };
      yield* Effect.annotateCurrentSpan(fields);
      yield* Effect.addFinalizer(() =>
        revokeCredentials(worker, name, fields, "the installation token expires within the hour"),
      );
      const publish = (token: Redacted.Redacted<string>) =>
        issueTime.pipe(
          Effect.flatMap((issuedAt) =>
            worker.client.credentials(
              name,
              credentialsFor(worker.address, Option.some(token), issuedAt),
            ),
          ),
          Effect.mapError(operationError(operation)),
        );
      const credential = yield* renewableCredential(
        codeHost.credential,
        repository,
        attemptId,
        permissions,
        { name: worker.address.name, kind: "cloudflare" },
        ({ value }) => publish(value),
      );
      return { refresh: credential.refresh(), scrub: credential.scrub };
    });

    type SandboxAccess = Effect.Success<ReturnType<typeof acquireSandbox>>;

    /** Runs git in the sandbox with the handlers' environment and `author` as author and committer. */
    const sandboxGit =
      (
        operation: ExecutorOperation,
        worker: CloudflareWorker,
        name: SandboxName,
        access: Option.Option<SandboxAccess>,
        author: Option.Option<WriterAccount>,
      ) =>
      (args: ReadonlyArray<string>) =>
        Option.match(access, { onNone: () => Effect.void, onSome: ({ refresh }) => refresh }).pipe(
          Effect.andThen(
            commands.run(operation, worker.shellFor(name), "git", args, {
              environment: {
                ...sandboxEnvironment(worker),
                ...Option.match(author, { onNone: () => ({}), onSome: commitIdentity }),
              },
              scrub: Option.match(access, {
                onNone: () => (text: string) => text,
                onSome: ({ scrub }) => scrub,
              }),
            }),
          ),
        );

    /**
     * Destroys every sandbox of `worker` that this process doesn't use and that holds no
     * checkout: one whose container stopped, which lost its disk, or one without an Attempt
     * checkout, such as a failed preparation's or a preflight's. A sandbox with a checkout stays
     * for durable recovery.
     */
    const reconcileOrphans = Effect.fn("CloudflareExecutor.reconcileOrphans")(function* (
      worker: CloudflareWorker,
    ) {
      const fields = { worker: worker.address.name, owner: worker.owner };
      yield* Effect.annotateCurrentSpan(fields);
      const { sandboxes } = yield* worker.client.list.pipe(
        Effect.mapError(operationError("cleanup")),
      );
      const candidates = sandboxes.filter(({ name }) => !active.has(name));
      const destroyed = yield* Effect.forEach(
        candidates,
        (sandbox) =>
          Effect.gen(function* () {
            const holdsCheckout =
              sandbox.running &&
              (yield* commands
                .inspect("cleanup", worker.shellFor(sandbox.name), "sh", [
                  "-c",
                  'test -n "$(ls -A "$1" 2>/dev/null)"',
                  "sh",
                  `${WORKSPACE}/attempts`,
                ])
                .pipe(Effect.map(({ exitCode }) => exitCode !== 1)));
            if (holdsCheckout || active.has(sandbox.name)) {
              yield* Effect.logWarning(
                "Keeping a sandbox that holds a checkout for its Attempt's durable recovery",
                { ...fields, sandbox: sandbox.name, attemptId: sandbox.attempt },
              );
              return false;
            }
            yield* destroySandbox(
              worker,
              sandbox.name,
              sandbox.running
                ? "an orphan sandbox without a checkout"
                : "an orphan sandbox whose container stopped",
            );
            return true;
          }).pipe(
            Effect.tapError((error) =>
              Effect.logWarning(
                "Could not reconcile an orphan sandbox; it stays until the next start",
                {
                  ...fields,
                  sandbox: sandbox.name,
                  message: error.message,
                },
              ),
            ),
            Effect.orElseSucceed(() => false),
          ),
        { concurrency: 4 },
      );
      yield* Effect.logInfo("Reconciled the Worker's orphan sandboxes", {
        ...fields,
        listed: sandboxes.length,
        destroyed: destroyed.filter(Boolean).length,
      });
    });

    // Once per Worker per process; a failure is logged and the next start retries it.
    const orphansReconciled = yield* Cache.make({
      capacity: Number.POSITIVE_INFINITY,
      lookup: (worker: CloudflareWorker) =>
        reconcileOrphans(worker).pipe(
          Effect.tapError((error) =>
            Effect.logWarning(
              "Could not list the Worker's sandboxes; orphans stay until the next start",
              {
                worker: worker.address.name,
                message: error.message,
              },
            ),
          ),
          Effect.ignore,
        ),
    });

    const preflight = Effect.fn("CloudflareExecutor.preflight")(function* (
      workerName: WorkerName,
      brains: ReadonlyArray<BrainSpec>,
      _maxConcurrentAttempts: number,
      _image?: PreflightImage,
      decisions: ReadonlyArray<BrainSpec> = [],
    ) {
      yield* Effect.annotateCurrentSpan({ worker: workerName });
      const worker = yield* workerFor("preflight", workerName);
      const { address } = worker;
      const health = yield* worker.client.health.pipe(
        Effect.mapError((error) =>
          error.refused
            ? WorkerCapabilityError.make({
                worker: workerName,
                capability: "credentials",
                message: `The Cloudflare Worker at ${address.workerUrl.origin} refused the Access service token of cloudflare worker "${workerName}". Check the variables that access_client_id_env and access_client_secret_env name, and the Worker's ACCESS_CLIENT_ID and ACCESS_CLIENT_SECRET secrets.`,
                cause: error,
              })
            : operationError("preflight")(error),
        ),
      );
      if (!health.images.includes(address.image))
        return yield* WorkerCapabilityError.make({
          worker: workerName,
          capability: "toolchain",
          message: `The Cloudflare Worker at ${address.workerUrl.origin} has no image "${address.image}", which cloudflare worker "${workerName}" names; it has ${health.images.join(", ") || "none"}.`,
          cause: new Error(`images: ${health.images.join(",")}`),
        });
      const distinct = Arr.dedupe(brains);
      for (const brain of distinct) {
        const gap = brainGap(address, brain);
        if (Option.isSome(gap)) return yield* gap.value;
      }
      const reachable = decisions.filter((brain) => Option.isNone(brainGap(address, brain)));
      if (reachable.length < decisions.length)
        yield* Effect.logInfo(
          "The preflight reads no models for the decision brains that the sandbox can't run",
          { worker: workerName, decisions: decisions.length, reachable: reachable.length },
        );
      const checkInSandbox = Effect.suspend(() => {
        const name = sandboxName(worker.owner, PREFLIGHT_ATTEMPT);
        return Effect.scoped(
          Effect.gen(function* () {
            yield* claim(name);
            yield* Effect.addFinalizer(() =>
              destroySandbox(worker, name, "preflight checked the image").pipe(
                Effect.tapError((error) =>
                  Effect.logWarning(
                    "Could not destroy the preflight sandbox; the next start reconciles it",
                    {
                      worker: workerName,
                      message: error.message,
                    },
                  ),
                ),
                Effect.ignore,
              ),
            );
            yield* createSandbox("preflight", worker, name, PREFLIGHT_ATTEMPT);
            return yield* verifyHarnessReadiness(
              workerName,
              Option.none(),
              distinct,
              sandboxProbe(worker, name),
              { decisions: reachable },
            );
          }),
        );
      });
      const models = distinct.length + reachable.length === 0 ? [] : yield* checkInSandbox;
      yield* Effect.logInfo("Cloudflare Worker preflight verified", {
        worker: workerName,
        workerUrl: address.workerUrl.origin,
        image: address.image,
        protocol: health.protocol,
        providers: worker.providers.join(","),
      });
      // Each Attempt has a sandbox of its own, so none shares a machine with another.
      return { ...fullPreflight, models };
    }, logPreflightFailure);

    /**
     * Returns the place of `attempt` in its sandbox `name`: its checkout, a linked worktree of
     * the sandbox's own cached clone. A preparation runs `create` before it grants credentials.
     */
    const sandboxPlace = (
      worker: CloudflareWorker,
      name: SandboxName,
      attempt: SandboxAttempt,
      options: {
        readonly create: Effect.Effect<void, ExecutorError>;
        readonly dispose: AttemptPlace["dispose"];
      },
    ): AttemptPlace => {
      const shell = worker.shellFor(name);
      const layout = {
        ...layoutFor(attempt.repository, attempt.attemptId),
        roots: [`${WORKSPACE}/repos`, `${WORKSPACE}/attempts`],
      };
      const run = (operation: ExecutorOperation, command: string, args: ReadonlyArray<string>) =>
        Effect.asVoid(commands.run(operation, shell, command, args));
      const placeCommands: PlaceCommands = {
        git: (operation, args) =>
          sandboxGit(operation, worker, name, Option.none(), Option.none())(args),
        exists: (operation, path) => exists(operation, worker, name, path),
        makeDirectories: (paths) => run("prepare", "mkdir", ["-p", ...paths]),
        remove: (operation, path) => run(operation, "rm", ["-rf", path]),
        rename: (from, to) => run("prepare", "mv", [from, to]),
        writeExecutable: (path, content) =>
          run("prepare", "sh", ["-c", WRITE_EXECUTABLE_SCRIPT, "sh", path, content]),
      };
      const accessFor = Effect.fnUntraced(function* (operation: "prepare" | "cleanup") {
        const access = yield* acquireSandbox(
          worker,
          name,
          attempt.attemptId,
          attempt.repository,
          attempt.permissions,
          operation,
        );
        const granted: CheckoutAccess = {
          scrub: access.scrub,
          inCheckout: (command, program, args, limit) =>
            access.refresh.pipe(
              Effect.andThen(
                commands.run(command, shell, program, args, {
                  maxOutputBytes: Option.getOrUndefined(limit),
                  cwd: layout.worktree,
                  environment: sandboxEnvironment(worker),
                  scrub: access.scrub,
                }),
              ),
            ),
          git: (command, args, author) =>
            sandboxGit(command, worker, name, Option.some(access), Option.some(author))(args),
        };
        return granted;
      });
      return {
        host: name,
        commands: placeCommands,
        access: {
          prepare: () =>
            Effect.gen(function* () {
              yield* options.create;
              const granted = yield* accessFor("prepare");
              const preparation: PreparationAccess = {
                ...granted,
                checkout: (author) =>
                  linkedWorktreeCheckout(placeCommands, layout, (operation, args) =>
                    granted.git(operation, args, author),
                  ),
                children: (spec) =>
                  Effect.gen(function* () {
                    yield* watchDrain(worker, name, attempt.attemptId).pipe(Effect.forkScoped);
                    const { harness } = spec.agent.brain;
                    return {
                      host: shell,
                      machine: Option.none(),
                      environment: sandboxEnvironment(worker, Option.some(harness)),
                      gatewayCredential: Effect.succeed(gatewayCredential(worker, harness)),
                    };
                  }),
              };
              return preparation;
            }),
          cleanup: accessFor("cleanup"),
        },
        stop: (operation) => stopCommands(operation, worker, name),
        form: linkedWorktreeForm(placeCommands, {
          layout,
          url: codeHost.cloneUrl(attempt.repository),
          // Each sandbox has its own cached clone.
          sharesCache: false,
        }),
        dispose: options.dispose,
      };
    };

    /** Destroys the sandbox `name`, and logs a failure, after which the next start reconciles it. */
    const destroyOrLog = (worker: CloudflareWorker, name: SandboxName, reason: string) =>
      destroySandbox(worker, name, reason).pipe(
        Effect.tapError((error) =>
          Effect.logError("Could not destroy the Attempt's sandbox; the next start reconciles it", {
            worker: worker.address.name,
            host: name,
            message: error.message,
          }),
        ),
        Effect.ignore,
      );

    /**
     * Refuses a brain that the sandbox can't run, claims the Attempt's sandbox, and returns its
     * place. A reattachment fails if the sandbox no longer runs. A new Attempt's sandbox is
     * created, and its harness checked, before any credential is granted; a reattached sandbox
     * is the container that was checked when it was created.
     */
    const admit = Effect.fnUntraced(function* (request: CheckoutRequest) {
      const worker = yield* attemptWorkerFor("prepare", request.worker, request.attemptId);
      const gap = brainGap(worker.address, request.agent.brain);
      if (Option.isSome(gap)) {
        yield* Effect.logWarning("Refused an Attempt whose brain the sandbox can't run", {
          attemptId: request.attemptId,
          worker: request.worker,
          repository: request.repository,
          loop: request.loop,
          permissions: request.permissions,
          reattach: request.reattach,
          message: gap.value.message,
        });
        return yield* gap.value;
      }
      const name = sandboxName(worker.owner, request.attemptId);
      yield* claim(name);
      yield* Cache.get(orphansReconciled, worker);
      if (request.reattach) {
        const summary = yield* worker.client
          .get(name)
          .pipe(Effect.mapError(operationError("prepare")));
        if (!Option.exists(summary, ({ running }) => running))
          return yield* ExecutorOperationError.make({
            operation: "prepare",
            message: "The reattached attempt's sandbox no longer runs, so its checkout is gone",
            cause: new Error(name),
          });
      }
      const fields = { attemptId: request.attemptId, worker: request.worker, host: name };
      return sandboxPlace(worker, name, request, {
        create: request.reattach
          ? Effect.void
          : createSandbox("prepare", worker, name, request.attemptId).pipe(
              Effect.andThen(
                verifyHarnessReadiness(
                  request.worker,
                  Option.none(),
                  [request.agent.brain],
                  sandboxProbe(worker, name),
                ),
              ),
            ),
        // Runs after `acquireSandbox` revoked the credentials, so a sandbox that stays holds none.
        dispose: (checkout) =>
          CheckoutDisposition.$match(checkout, {
            Kept: ({ reason }) =>
              Effect.logInfo("Keeping the Attempt's sandbox with its checkout", {
                ...fields,
                reason,
              }).pipe(Effect.andThen(holdSandbox(worker, name, reason))),
            Removed: () => destroyOrLog(worker, name, "the Attempt's resources were released"),
          }),
      });
    });

    /** Returns the place of `attempt` in its sandbox, or `None` if the sandbox is gone. */
    const locate = Effect.fnUntraced(function* (attempt: AttemptRecovery) {
      const worker = yield* attemptWorkerFor("cleanup", attempt.worker, attempt.attemptId);
      const name = sandboxName(worker.owner, attempt.attemptId);
      yield* claim(name);
      yield* Cache.get(orphansReconciled, worker);
      const summary = yield* worker.client
        .get(name)
        .pipe(Effect.mapError(operationError("cleanup")));
      if (Option.isNone(summary)) {
        yield* Effect.logInfo("The Attempt's sandbox is gone; nothing is left to reconcile", {
          attemptId: attempt.attemptId,
          worker: attempt.worker,
          host: name,
        });
        return Option.none<RecoveredPlace>();
      }
      const present = yield* Ref.make(false);
      const place = sandboxPlace(worker, name, attempt, {
        // A recovery prepares no checkout.
        create: Effect.void,
        dispose: (checkout) =>
          Effect.gen(function* () {
            if (checkout._tag === "Removed")
              return yield* destroyOrLog(
                worker,
                name,
                (yield* Ref.get(present)) ? "its checkout was reconciled" : "its checkout is gone",
              );
            // A failed recovery leaves the sandbox for the next one.
            if (checkout.reason === "recovery") return;
            yield* Effect.logWarning("Keeping the sandbox, whose checkout holds unpushed work", {
              attemptId: attempt.attemptId,
              host: name,
              reason: checkout.reason,
            });
            yield* holdSandbox(worker, name, "its checkout holds unpushed work");
          }),
      });
      return Option.some<RecoveredPlace>({
        place,
        checkout: (summary.value.running
          ? place.commands.exists("cleanup", place.form.layout.worktree)
          : Effect.succeed(false)
        ).pipe(Effect.tap((held) => Ref.set(present, held))),
        // A sandbox without the checkout is destroyed.
        leftover: true,
      });
    });
    return Context.make(
      Executor,
      Executor.of({
        kind: "cloudflare",
        recover: (attempt, record, commitAuthor) =>
          lifecycle.recover(attempt, record, commitAuthor, locate(attempt)),
        cancel: lifecycle.cancel,
        intervene: lifecycle.intervene,
        isLive: lifecycle.isLive,
        outcome: lifecycle.outcome,
        preflight,
        prepare: (request) => lifecycle.prepare(request, admit(request)),
        sweep: Effect.void,
      }),
    ).pipe(Context.add(CloudflareWorkers, membership));
  });

/**
 * The executor for `cloudflare` Workers. Each Attempt runs in its own sandbox, which the
 * Worker deployed from `@usine/cloudflare` creates; the Attempt is coordinated in this
 * process (`AttemptRuntime`), and each child and git command runs in the sandbox through the
 * sandbox shell. A live Attempt reattaches to its sandbox after an orchestrator restart.
 * Requires Node.
 */
export const layer = (
  options: CloudflareExecutorOptions,
): Layer.Layer<
  Executor | CloudflareWorkers,
  never,
  | AttemptRuntime
  | Harnesses
  | ChildProcessSpawner.ChildProcessSpawner
  | CodeHost
  | Digest.Digest
  | HttpClient.HttpClient
> => Layer.effectContext(makeCloudflareExecutor(options));

export type {
  CloudflareExecutorOptions,
  CloudflareProviderKey,
  CloudflareWorkerAddress,
} from "./model.ts";

export { CloudflareWorkers } from "./workers.ts";

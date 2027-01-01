import { singleAttemptWindows } from "../windows.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { Agent, AgentName, AgentPersona, githubSignature } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  ChildSessionBudget,
  SessionFinished,
} from "@usine/core/agent/session";
import { AttemptId, AttemptTask } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { InfraFailure } from "@usine/core/attempt/failure";
import type { AttemptRecovery, AttemptSalvage, RecoverySink } from "@usine/core/attempt/salvage";
import { SalvageRef } from "@usine/core/attempt/salvage";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { WriterAccount, BotLogin, WriterAccountId, WorkerName } from "@usine/core/worker";
import { AttemptRuntime, FailureRecorded } from "@usine/durable/attempt-runtime";
import {
  completes,
  type StubParent,
  stubAttemptRuntime,
  StubStorage,
} from "@usine/durable/testing";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
} from "effect";
import { ChildProcess, ChildProcessSpawner, type CommandLine } from "effect/process";
import { TestClock } from "effect/testing";
import { allowlistedEnvironment } from "../../src/child-command.ts";
import {
  type AttemptPlace,
  type CheckoutAccess,
  checkoutLifecycleFor,
  type PreparationAccess,
  type RecoveredPlace,
} from "../../src/checkout/checkout.ts";
import {
  CheckoutRequest,
  CodeHost,
  ExecutorOperationError,
  WorkerCredential,
} from "../../src/executor.ts";
import type { ReattachmentRetry } from "../../src/reattachment.ts";
import type { CheckoutDisposition } from "../../src/provision.ts";
import { localPlacesFor } from "../../src/local/place.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
const plainArgs = (command: { readonly args: ReadonlyArray<CommandLine.Word> }): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));

export const COMMIT_AUTHOR = WriterAccount.make({
  login: BotLogin.make("usine-test[bot]"),
  id: WriterAccountId.make(4242),
});

const TEST_AGENT = Agent.make({
  name: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-4-6"),
    options: { effort: Effort.make("high") },
  }),
  persona: AgentPersona.make("Implement the task."),
});

export const WORKER = WorkerName.make("local");
export const ATTEMPT_ID = AttemptId.make("local-run/execute/1");
/** A comment that the Attempt's Agent posted on issue 42 a minute after `postSignedComments`. */
export const COMMENT = "https://github.com/acme/demo/issues/42#issuecomment-7";
/** A comment that the Attempt's Agent posted on issue 42 ten minutes after `postSignedComments`. */
export const LATER_COMMENT = "https://github.com/acme/demo/issues/42#issuecomment-8";

/** The request of an Attempt on issue 42, with the bot login that the fake `gh` lists comments for. */
export const request = CheckoutRequest.make({
  attemptId: ATTEMPT_ID,
  worker: WORKER,
  repository: RepositoryName.make("acme/demo"),
  loop: LoopName.make("implement"),
  permissions: "write",
  revision: RepositoryRevision.make("main"),
  payload: { number: 42, url: "https://github.com/acme/demo/issues/42" },
  task: AttemptTask.make("Complete the local task"),
  agent: TEST_AGENT,
  maxChildren: ChildSessionBudget.make(4),
  maxAttemptMinutes: Option.none(),
  maxAttemptTokens: Option.none(),
  salvageRef: SalvageRef.make("usine/salvage/local-run/1"),
  resume: Option.none(),
  requiresCi: false,
  commitAuthor: COMMIT_AUTHOR,
  writerLogin: Option.some(BotLogin.make("usine-test[bot]")),
});

/** Returns `request` for the Attempt `local-run/execute/<number>`. */
export const requestFor = (number: number) =>
  CheckoutRequest.make({ ...request, attemptId: AttemptId.make(`local-run/execute/${number}`) });

export const reattaching = (checkout: CheckoutRequest = request) =>
  CheckoutRequest.make({ ...checkout, reattach: true });

/** The retry of a reattachment that starts now with a limit of `minutes`. */
export const retryFor = (
  minutes: number,
  onRetry: ReattachmentRetry["onRetry"] = () => Effect.void,
) =>
  Effect.map(DateTime.now, (now): ReattachmentRetry => ({
    limit: Option.some({ minutes, deadline: DateTime.add(now, { minutes }) }),
    onRetry,
  }));

/**
 * Runs `prepare`, a reattachment whose tries fail, with a limit of one minute. Moves the
 * `TestClock` past the limit once a try has failed, and returns the failure.
 */
export const failureAtLimit = <A, E, R>(
  prepare: (retry: ReattachmentRetry) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    const retry = yield* retryFor(1, () => Effect.asVoid(Deferred.succeed(failed, undefined)));
    const running = yield* prepare(retry).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(failed);
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(running);
  });

/** The windows of `ATTEMPT_ID` alone on its Item, open since before any test time. */
export const aloneOnItem = singleAttemptWindows(ATTEMPT_ID, Option.none());

/** A sink that records the salvages and comments of one Attempt. */
export const recordingSink = (overrides: Partial<AttemptChannel.Sink> = {}) => {
  const salvaged: Array<AttemptSalvage> = [];
  const comments: Array<string> = [];
  const sink: AttemptChannel.Sink = {
    append: () => Effect.void,
    outOfMemory: () => Effect.void,
    transcript: Effect.succeed([]),
    windows: aloneOnItem,
    salvage: (salvage) => Effect.sync(() => void salvaged.push(salvage)),
    comments: (posted) =>
      Effect.sync(
        () => void comments.push(...posted.map(({ kind, url }) => `${kind} ${url.href}`)),
      ),
    ...overrides,
  };
  return { salvaged, comments, sink };
};

/** A recovery sink that records salvages and comments. */
export const recoverySink = () => {
  const salvaged: Array<AttemptSalvage> = [];
  const comments: Array<string> = [];
  const sink: RecoverySink<never> = {
    salvage: (salvage) => Effect.sync(() => void salvaged.push(salvage)),
    comments: (posted) =>
      Effect.sync(
        () => void comments.push(...posted.map(({ kind, url }) => `${kind} ${url.href}`)),
      ),
    windows: aloneOnItem,
  };
  return { salvaged, comments, sink };
};

/** The recovery of `ATTEMPT_ID`, open and unsuccessful unless `overrides` say otherwise. */
export const recovery = (overrides: Partial<AttemptRecovery> = {}): AttemptRecovery => ({
  attemptId: ATTEMPT_ID,
  worker: WORKER,
  repository: request.repository,
  ref: request.salvageRef,
  permissions: "write",
  succeeded: false,
  open: true,
  rejected: Option.none(),
  ...overrides,
});

/** A parent that fails the Attempt like a crash. */
export const fails: StubParent = () =>
  Effect.fail(InfraFailure.make({ message: "The parent stopped", cause: new Error("crash") }));

/** A parent that completes `started`, then runs until its task is canceled. */
export const working =
  (started: Deferred.Deferred<void>): StubParent =>
  () =>
    Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));

/** A command that the stand's spawner started, with the environment it was given. */
export interface SpawnedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Whether the command also receives this process's environment. */
  readonly inheritsEnvironment: boolean;
  readonly environment: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>;
}

/** A temporary instance: a bare origin with one commit on `main`, and the Workers' directory. */
export interface Stand {
  readonly root: string;
  readonly origin: string;
  readonly workersRoot: string;
  /** The Attempts that a credential was issued for, in order. */
  readonly issued: Array<AttemptId>;
  /** Each command that the spawner started, in order. */
  readonly spawned: Array<SpawnedCommand>;
  /** What the fake `gh` returns for the conversation comments of issue 42. */
  issueComments: string;
}

/** Runs `command` and fails the test if it exits with a nonzero code. */
export const git = Effect.fn("test.git")(function* (args: ReadonlyArray<string>, cwd?: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(ChildProcess.make("git", args, cwd === undefined ? {} : { cwd }), {
      includeStderr: true,
    })
    .pipe(Effect.orDie);
});

/** Commits the staged changes, or an empty commit with `allowEmpty`, in the repository at `cwd`. */
export const commit = (cwd: string, message: string, allowEmpty = false) =>
  git(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      ...(allowEmpty ? ["--allow-empty"] : []),
      "-m",
      message,
    ],
    cwd,
  );

/** Fails the test unless `path` exists exactly when `expected` is true. */
export const expectPath = (path: string, expected: boolean, message?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const present = yield* fs.exists(path).pipe(Effect.orDie);
    if (present !== expected)
      return yield* Effect.die(
        message ?? `${path} ${expected ? "is missing" : "is still on disk"}`,
      );
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

/** Writes `content` to `file` in the checkout at `cwd`, so that salvage finds uncommitted work. */
export const writeWork = (cwd: string, file = "work.txt", content = "work\n") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${cwd}/${file}`, content);
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.orDie);

/** A parent that writes uncommitted work in its checkout, then fails like a crash. */
export const failsWithWork: StubParent = (context) =>
  writeWork(context.request.cwd).pipe(Effect.andThen(fails(context)));

/** Makes origin refuse every push with `message` from its `pre-receive` hook. */
export const refusePushes = (stand: Stand, message: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const hook = `${stand.origin}/hooks/pre-receive`;
    yield* fs.writeFileString(hook, `#!/bin/sh\necho '${message}' >&2\nexit 1\n`, { mode: 0o755 });
  }).pipe(Effect.orDie);

/**
 * Makes the fake `gh` list `COMMENT` and `LATER_COMMENT` on issue 42 by `login`, signed by the
 * Attempt's Agent, after the Attempt was prepared. Returns when the comments are posted.
 */
export const postSignedComments = (stand: Stand, login = "usine-test[bot]") =>
  Effect.map(DateTime.now, (now) => {
    const signed = (url: string, minutes: number) => {
      const at = DateTime.formatIso(DateTime.add(now, { minutes }));
      return {
        html_url: url,
        body: `Fixed.\n\n${githubSignature(TEST_AGENT.name)}`,
        user: { login },
        created_at: at,
        updated_at: at,
      };
    };
    stand.issueComments = jsonKey([[signed(COMMENT, 1), signed(LATER_COMMENT, 10)]]);
    return now;
  });

/**
 * Runs `use` with a new stand in a temporary directory, with Node's platform services and a
 * spawner that records each command and answers `gh` from the stand.
 */
export const withStand = <A, E, R>(use: (stand: Stand) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-checkout-" });
    const origin = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    yield* fs.makeDirectory(seed);
    yield* git(["init", "--bare", "--initial-branch=main", origin]);
    yield* git(["init", "--initial-branch=main"], seed);
    yield* fs.writeFileString(path.join(seed, "README.md"), "# fixture\n");
    yield* git(["add", "README.md"], seed);
    yield* commit(seed, "fixture");
    yield* git(["push", origin, "main"], seed);
    const workersRoot = path.join(root, "workers");
    const stand: Stand = {
      root,
      origin,
      workersRoot,
      issued: [],
      spawned: [],
      issueComments: "[[]]",
    };
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const github = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand")
        stand.spawned.push({
          command: command.command,
          args: plainArgs(command),
          inheritsEnvironment:
            command.options.extendEnv === true || command.options.env === undefined,
          environment: command.options.env ?? {},
        });
      if (command._tag !== "StandardCommand" || command.command !== "gh")
        return spawner.spawn(command);
      const listsComments = plainArgs(command).some((arg) =>
        arg.startsWith("repos/acme/demo/issues/42/comments?"),
      );
      return spawner.spawn(
        ChildProcess.make("printf", ["%s", listsComments ? stand.issueComments : "[[]]"], {
          cwd: command.options.cwd,
        }),
      );
    });
    return yield* use(stand).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, github),
    );
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer]));

export interface ProcessOptions {
  readonly parent?: StubParent;
  readonly storage?: StubStorage;
  /** Wraps the stub runtime, for tests that change one of its durable operations. */
  readonly runtime?: (stub: Layer.Layer<AttemptRuntime>) => Layer.Layer<AttemptRuntime>;
  /** Issues the Attempts' credentials instead of the test token. */
  readonly credentials?: Layer.Layer<CodeHost>;
}

/**
 * Runs `use` in one orchestrator process: the checkout lifecycle of the local kind on `stand`, with
 * each parent scripted by `parent` on `storage`. Running it again on the same storage simulates a
 * restart.
 */
export const inProcess = <A, E, R>(
  stand: Stand,
  options: ProcessOptions,
  use: (process: {
    readonly lifecycle: Effect.Success<ReturnType<typeof checkoutLifecycleFor>>;
    readonly placeFor: Effect.Success<ReturnType<typeof localPlacesFor>>["placeFor"];
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const lifecycle = yield* checkoutLifecycleFor({
      spanPrefix: "LocalExecutor",
      label: "local",
      interruptGrace: "200 millis",
    });
    const { PATH } = yield* allowlistedEnvironment(["PATH"]);
    const { placeFor } = yield* localPlacesFor({
      workersRoot: stand.workersRoot,
      credentialsRoot: `${stand.root}/credentials`,
      repositoryUrl: () => stand.origin,
      // A home without git configuration, so only the Attempt's environment applies.
      baseEnvironment: { PATH: PATH ?? "", HOME: stand.root },
    });
    return yield* use({ lifecycle, placeFor });
  }).pipe(
    Effect.scoped,
    Effect.provide([
      (options.runtime ?? ((stub) => stub))(
        stubAttemptRuntime(options.storage ?? new StubStorage(), options.parent ?? completes),
      ),
      options.credentials ??
        Layer.succeed(CodeHost)({
          cloneUrl: (name) => `https://github.com/${name}.git`,
          webUrl: (name) => `https://github.com/${name}`,
          credential: (_repository, attemptId) =>
            Effect.map(DateTime.now, (now) => {
              stand.issued.push(attemptId);
              return WorkerCredential.make({
                value: Redacted.make("checkout-test-token"),
                expiresAt: DateTime.add(now, { hours: 1 }),
              });
            }),
        }),
    ]),
  );

/**
 * Prepares and launches `checkout` in one process on `storage`, and stops the process while its
 * parent runs, so the parent task stays live and the checkout stays for a reattachment.
 */
export const stopMidAttempt = (
  stand: Stand,
  storage: StubStorage,
  checkout: CheckoutRequest = request,
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    yield* inProcess(stand, { parent: working(started), storage }, ({ lifecycle, placeFor }) =>
      Effect.gen(function* () {
        const prepared = yield* lifecycle.prepare(checkout, Effect.succeed(placeFor(checkout)));
        const launch = yield* prepared.launch(recordingSink().sink).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(launch);
      }),
    );
  });

/** Returns the event of a disposal with `checkout`. */
const disposed = (checkout: CheckoutDisposition) =>
  checkout._tag === "Kept" ? `dispose Kept(${checkout.reason})` : "dispose Removed";

/** Returns `place` whose preparation access is `change` applied to the access it acquires. */
const withPreparation = (
  place: AttemptPlace,
  change: (access: PreparationAccess) => PreparationAccess,
): AttemptPlace => ({
  ...place,
  access: { ...place.access, prepare: (brain) => Effect.map(place.access.prepare(brain), change) },
});

/**
 * Returns `place` with its stop, access, and disposal recorded in `events`, in order, and each
 * git command at the place, each command with its access, and each git command in the checkout
 * that a preparation creates in `commands`, as `command args…`.
 */
export const observe = (place: AttemptPlace) => {
  const events: Array<string> = [];
  const commands: Array<string> = [];
  const note = (event: string) => Effect.sync(() => void events.push(event));
  const ran = (command: string, args: ReadonlyArray<string>) =>
    Effect.sync(() => void commands.push([command, ...args].join(" ")));
  const recorded = <A extends CheckoutAccess>(access: A): A => {
    const inCheckout: CheckoutAccess["inCheckout"] = (operation, command, args, limit) =>
      ran(command, args).pipe(Effect.andThen(access.inCheckout(operation, command, args, limit)));
    const git: CheckoutAccess["git"] = (operation, args, author) =>
      ran("git", args).pipe(Effect.andThen(access.git(operation, args, author)));
    return { ...access, inCheckout, git };
  };
  const held = <A extends CheckoutAccess, E, R>(name: string, access: Effect.Effect<A, E, R>) =>
    note(name).pipe(
      Effect.andThen(access),
      Effect.map(recorded),
      Effect.tap(() => Effect.addFinalizer(() => note(`${name} released`))),
    );
  const observed: AttemptPlace = {
    ...place,
    commands: {
      ...place.commands,
      git: (operation, args) =>
        ran("git", args).pipe(Effect.andThen(place.commands.git(operation, args))),
    },
    stop: (operation) => note(`stop ${operation}`).pipe(Effect.andThen(place.stop(operation))),
    access: {
      prepare: (brain) =>
        held("access", place.access.prepare(brain)).pipe(
          Effect.map((access) => ({
            ...access,
            checkout: (author) => {
              const operations = access.checkout(author);
              return {
                ...operations,
                git: (operation, args) =>
                  ran("git", args).pipe(Effect.andThen(operations.git(operation, args))),
              };
            },
          })),
        ),
      cleanup: held("cleanup access", place.access.cleanup),
    },
    dispose: (checkout) => note(disposed(checkout)).pipe(Effect.andThen(place.dispose(checkout))),
  };
  return { place: observed, events, commands };
};

/**
 * Returns `place` whose `phase` reports it was reached, then blocks until interrupted: before the
 * access is acquired, once the staging clone exists, or once the checkout exists.
 */
export const blockedAt = (
  place: AttemptPlace,
  phase: "access" | "clone" | "checkout",
  reached: Deferred.Deferred<void>,
): AttemptPlace => {
  const block = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
  if (phase === "access") return { ...place, access: { ...place.access, prepare: () => block } };
  if (phase === "clone")
    return withPreparation(place, (access) => ({
      ...access,
      git: (operation, args, author) =>
        args[0] === "clone"
          ? access.git(operation, args, author).pipe(Effect.andThen(block))
          : access.git(operation, args, author),
    }));
  return withPreparation(place, (access) => ({
    ...access,
    checkout: (author) => {
      const operations = access.checkout(author);
      return {
        ...operations,
        git: (operation, args) =>
          args.includes("update-ref") ? block : operations.git(operation, args),
      };
    },
  }));
};

/** Returns `place` whose access fails the script that prepares the step output directory. */
export const failingOutputs = (place: AttemptPlace): AttemptPlace =>
  withPreparation(place, (access) => ({
    ...access,
    inCheckout: (operation, command, args, limit) =>
      operation === "prepare" && command === "node"
        ? Effect.fail(
            ExecutorOperationError.make({
              operation,
              message: "node exited with code 3",
              cause: new Error("exit 3"),
            }),
          )
        : access.inCheckout(operation, command, args, limit),
  }));

/** Returns `place` whose reattachment blocks once it has its access, and reports that in `reached`. */
export const blockedWithAccess = (
  place: AttemptPlace,
  reached: Deferred.Deferred<void>,
): AttemptPlace =>
  withPreparation(place, (access) => ({
    ...access,
    inCheckout: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
  }));

/** Returns the commit that `ref` points at in origin, or `None`. */
export const originRef = (stand: Stand, ref: string) =>
  git([
    "--git-dir",
    stand.origin,
    "for-each-ref",
    "--format=%(objectname)",
    `refs/heads/${ref}`,
  ]).pipe(Effect.map((output) => Option.fromNullishOr(output.trim() || undefined)));

/**
 * Returns the `locate` of a recovery that finds `place`, like the local kind: the checkout is
 * there if the listing has it (`listed`) and it exists.
 */
export const located = (place: AttemptPlace, listed = true) =>
  Effect.succeedSome<RecoveredPlace>({
    place,
    checkout: listed
      ? place.commands.exists("cleanup", place.form.layout.worktree)
      : Effect.succeed(false),
    leftover: false,
  });

/** Removes the checkout at `layout.worktree` outside the lifecycle. */
export const removeCheckout = (layout: AttemptPlace["form"]["layout"]) =>
  git(["--git-dir", layout.cache, "worktree", "remove", "--force", layout.worktree]);

/** A child session event whose answer returned at its background wait limit if `passed`. */
export const childFinished = (passed: boolean) =>
  Effect.map(DateTime.now, (sentAt) =>
    AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId: ATTEMPT_ID,
      sequence: AttemptChannel.Sequence.make(1),
      sentAt,
      payload: AttemptChannel.SessionEvent.make({
        event: SessionFinished.make({
          session: ChildSession.make({
            id: AgentSessionId.make("child"),
            parentId: AgentSessionId.make("parent"),
            agent: AgentName.make("developer"),
            brain: request.agent.brain,
          }),
          backgroundWaitLimitPassed: passed,
        }),
      }),
    }),
  );

/** A parent that writes uncommitted work in its checkout, then completes. */
export const completesWithWork: StubParent = (context) =>
  writeWork(context.request.cwd).pipe(Effect.andThen(completes(context)));

/** A parent that commits its work on the new branch `branch`, then completes without a push. */
export const completesOnBranch =
  (branch: string): StubParent =>
  (context) => {
    const { cwd } = context.request;
    return git(["switch", "-c", branch], cwd).pipe(
      Effect.andThen(writeWork(cwd)),
      Effect.andThen(git(["add", "--all"], cwd)),
      Effect.andThen(commit(cwd, "work")),
      Effect.andThen(completes(context)),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    );
  };

/** A stub runtime that fails to record a harvested result, so the report stays unharvested. */
export const failingResultWrite = (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        recordResult: () =>
          InfraFailure.make({ message: "Result write failed", cause: "storage unavailable" }),
      }),
    ),
  ).pipe(Layer.provide(stub));

/** A stub runtime whose attempt journal has the attempt's failure from before a restart. */
export const parentFailed = (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        isLive: () => Effect.succeed(false),
        finished: () =>
          Effect.succeedSome(
            FailureRecorded.make({
              failure: InfraFailure.make({ message: "The parent stopped", cause: "crash" }),
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(stub));

/** A stub runtime that can't cancel a parent task while `refusing.value` is true. */
export const refusingCancel =
  (refusing: { value: boolean }) => (stub: Layer.Layer<AttemptRuntime>) =>
    Layer.effect(
      AttemptRuntime,
      Effect.map(AttemptRuntime, (runtime) =>
        AttemptRuntime.of({
          ...runtime,
          cancel: (attemptId) =>
            refusing.value
              ? InfraFailure.make({ message: "Cancel failed", cause: "storage unavailable" })
              : runtime.cancel(attemptId),
        }),
      ),
    ).pipe(Layer.provide(stub));

import { anthropic, openai } from "@usine/core/agent/provider";
import { harnessesLive } from "@usine/agents/harness/node";
import type { AttemptConnections } from "../../src/executor.ts";
import type { CloudflareWorkerAddress } from "../../src/cloudflare/model.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { RemoteShell, sshArguments } from "@usine/agents/child-host";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { Agent } from "@usine/core/agent";
import { InfraFailure } from "@usine/core/attempt/failure";
import { CloudflareImageName, WorkerName } from "@usine/core/worker";
import { AttemptRuntime, type AttemptRequest } from "@usine/durable/attempt-runtime";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";
import { Effect, Layer, Redacted, Ref, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fileURLToPath } from "node:url";
import { layer as cloudflareLayer } from "../../src/cloudflare/cloudflare.ts";
import type { CloudflareProviderKey } from "../../src/cloudflare/model.ts";
import {
  CheckoutRequest,
  CodeHost,
  CredentialUnavailableError,
  hostLoginLockLayer,
} from "../../src/executor.ts";
import { aloneOnItem, type mintingProvider, request as sshRequest } from "../ssh/support.ts";
import { ACCESS_CLIENT_ID, ACCESS_CLIENT_SECRET, type FakeSandbox } from "./fake-worker.ts";

export const WORKER = WorkerName.make("cf-one");
export const INSTANCE = "github-app-1";
export const OWNER = `${INSTANCE}.${WORKER}`;
export const SANDBOX = `${OWNER}.remote-run_execute_1`;
export const WORKTREE = "/home/usine/workspace/attempts/remote-run_execute_1";
const SHELL = fileURLToPath(new URL("../../src/cloudflare/shell/shell.ts", import.meta.url));
/**
 * The Node.js arguments that start the sandbox shell with the compile cache in the system's
 * temporary directory, which cuts the startup that each command in a sandbox pays to load `effect`.
 */
export const SHELL_ARGS = [
  "--no-warnings",
  "--import",
  'data:text/javascript,import{enableCompileCache}from"node:module";enableCompileCache()',
  SHELL,
];
/**
 * The time, in milliseconds, of a test that runs commands in a sandbox. Each command starts the
 * sandbox shell, and these tests run up to 30 commands in sequence.
 */
export const SANDBOX_TEST_TIMEOUT = 90_000;
export const ANTHROPIC: CloudflareProviderKey = {
  provider: anthropic.id,
  apiKey: Redacted.make("sk-ant-test-key"),
};
export const OPENAI: CloudflareProviderKey = {
  provider: openai.id,
  apiKey: Redacted.make("sk-openai-test-key"),
};

export const request = CheckoutRequest.make({ ...sshRequest, worker: WORKER });

/** A credential provider that can't reach GitHub, so it issues no token. */
export const unreachableGitHub: ReturnType<typeof mintingProvider> = {
  minted: [],
  permissions: [],
  workers: [],
  layer: Layer.succeed(CodeHost)({
    cloneUrl: (name) => `https://github.com/${name}.git`,
    webUrl: (name) => `https://github.com/${name}`,
    credential: (repository) =>
      Effect.fail(
        CredentialUnavailableError.make({
          repository,
          reason: "unreachable",
          message: "GitHub didn't answer the installation token request",
          cause: new Error("ETIMEDOUT"),
        }),
      ),
  }),
};

export const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

export const brain = (harness: Harness) =>
  Agent.make({
    ...request.agent,
    brain: BrainSpec.make({
      harness,
      model: ModelId.make("model"),
      options: { effort: Effort.make("high") },
    }),
  });

export const executor = (
  worker: { readonly url: URL },
  credentials: ReturnType<typeof mintingProvider>,
  parent: StubParent = completes,
  storage: StubStorage = new StubStorage(),
  providers: ReadonlyArray<CloudflareProviderKey> = [ANTHROPIC],
  accessClientSecret = ACCESS_CLIENT_SECRET,
  runtime = stubAttemptRuntime(storage, parent),
  connections: { readonly attemptConnections?: AttemptConnections<CloudflareWorkerAddress> } = {},
) =>
  cloudflareLayer({
    ...connections,
    workers: [
      {
        name: WORKER,
        workerUrl: worker.url,
        accessClientId: Redacted.make(ACCESS_CLIENT_ID),
        accessClientSecret: Redacted.make(accessClientSecret),
        image: CloudflareImageName.make("usine"),
        instanceType: "standard-4",
        providers,
      },
    ],
    instance: INSTANCE,
    shell: { command: process.execPath, args: SHELL_ARGS },
    interruptGrace: "2 seconds",
    drainPollInterval: "100 millis",
  }).pipe(
    Layer.provide(harnessesLive),
    Layer.provide(credentials.layer),
    Layer.provide(runtime),
    Layer.provide(hostLoginLockLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );

export const runningSandbox = (
  name: string,
  attempt: string,
  paths: ReadonlyArray<string> = [],
): FakeSandbox => ({
  name,
  owner: OWNER,
  attempt,
  running: true,
  held: false,
  draining: false,
  github: [],
  providers: [],
  grant: "",
  issued: [],
  paths: new Set(paths),
  commands: [],
  stops: 0,
  processes: new Set(),
  grants: [],
});

/** Returns `runtime`, which can't cancel a parent task while `refusing` is true. */
export const refusingCancel = (refusing: Ref.Ref<boolean>, runtime: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.gen(function* () {
      const original = yield* AttemptRuntime;
      return AttemptRuntime.of({
        ...original,
        cancel: (id) =>
          Effect.gen(function* () {
            if (yield* Ref.get(refusing))
              return yield* InfraFailure.make({ message: "Stop refused", cause: "offline" });
            yield* original.cancel(id);
          }),
      });
    }),
  ).pipe(Layer.provide(runtime));

/** A parent that runs `cat` in the sandbox through its host, with `input` on stdin, and records the output. */
export const echoingParent =
  (input: string, output: Array<string>, seen: Array<AttemptRequest>): StubParent =>
  (context) =>
    Effect.gen(function* () {
      seen.push(context.request);
      const host = context.request.host;
      assert(Schema.is(RemoteShell)(host));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          host.ssh.command,
          sshArguments(host, {
            cwd: context.request.cwd,
            environment: context.request.environment,
            command: "cat",
            args: [],
          }),
          {
            env: { ...host.sshEnvironment },
            extendEnv: false,
            stdin: Stream.make(new TextEncoder().encode(input)),
          },
        ),
      );
      const currentStdout = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
      output.push(currentStdout);
      return yield* completes(context);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.orDie);

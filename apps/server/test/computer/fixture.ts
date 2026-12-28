import { NodeCrypto, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { catalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import {
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSource,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { TurnRequest } from "@usine/api/computer/link";
import type { ConversationView } from "@usine/api/conversation";
import { OperatorApi } from "@usine/api/operator";
import { ReadyOverview } from "@usine/api/overview";
import { LoadedInstance } from "@usine/config/instance";
import { UsineConfig } from "@usine/config/factory";
import { type PermissionGrant, ProjectScope } from "@usine/core/access";
import { AgentSessionId } from "@usine/core/agent/session";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { changeBusLayer } from "@usine/core/changes";
import { ComputerId } from "@usine/core/computer";
import { ConversationId, defaultFormat, MessageBody, TurnId } from "@usine/core/conversation";
import { CallTarget } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { computersLayer, type ComputerStore } from "@usine/orchestrator/computers";
import { memoryComputerStoreLayer } from "@usine/orchestrator/computers/memory";
import { conversationsLayer, SupervisorHandover } from "@usine/orchestrator/conversation";
import { memoryConversationStoreLayer } from "@usine/orchestrator/conversation/memory";
import { permissionsLayer } from "@usine/orchestrator/conversation/permissions";
import { memoryPermissionStoreLayer } from "@usine/orchestrator/conversation/permissions/memory";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import type { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { assert } from "@effect/vitest";
import {
  Clock,
  Config,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Inspectable,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, HttpServer } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// The Node server adapter requires the native HTTP server constructor.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the adapter takes a Node server.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { SupervisorSourceTrees } from "../../../../packages/orchestrator/src/conversation/service.ts";
import { fixedInstance } from "../../../../packages/orchestrator/test/support/current-instance.ts";
import { Authentication } from "../../src/auth/authentication.ts";
import { type Member, TokenName } from "../../src/auth/model.ts";
import type { AuthStore } from "../../src/auth/store.ts";
import type { TurnPlace } from "../../src/computer/turns.ts";
import { serverLayer } from "../../src/http.ts";
import { startupListener, webSocketLimits } from "../../src/listener.ts";
import { actingCallsLayer } from "../../src/supervisor/acting.ts";
import { turnAccessLayer } from "../../src/supervisor/turns.ts";
import { alice, authFixture, bob } from "../auth/fixture.ts";
import { apiCatalogs } from "../streams.ts";
import { testViewer } from "../support/viewer.ts";

export const laptopId = ComputerId.make("laptop");
export const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  effort: Effort.make("medium"),
});
export const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
export const repository = RepositoryName.make("acme/demo");
/** The commit of the source that turns read. */
export const revision = CommitSha.make("0123456789abcdef0123456789abcdef01234567");
export const onLaptop = { _tag: "Computer" as const, computer: laptopId, brain };

const instance = Schema.decodeEffect(UsineConfig)({
  version: 2,
  repos: [{ name: repository }],
  projects: [{ id: "alpha", name: "Alpha", repositories: [repository] }],
  settings: { supervisor: brain },
}).pipe(
  Effect.map((config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  ),
  Effect.orDie,
);

/** The supervisor of the instance, which answers for itself and records each seat that opens. */
const instancePlacement = (opened: Array<string>): SupervisorPlacementService => ({
  kind: "container",
  tools: "read",
  refusal: () => Option.none(),
  unavailable: Effect.succeedNone,
  changes: Stream.succeed(Option.none()),
  checked: Effect.succeedNone,
  recheck: Effect.succeedNone,
  brainUnavailable: () => Effect.succeedNone,
  open: ({ conversation }) =>
    Effect.suspend(() => {
      opened.push(conversation);
      return SupervisorUnavailable.make({ message: "The instance's own supervisor ran the turn." });
    }),
  run: () => Effect.die("The instance's supervisor opens no seat"),
  save: () => Effect.void,
});

/** An HTTP server on a local port, with the limits of an instance's WebSockets, and its origin. */
export const localServer = Effect.gen(function* () {
  const http = yield* Layer.build(
    NodeHttpServer.layer(createServer, {
      host: "127.0.0.1",
      port: 0,
      gracefulShutdownTimeout: "1 second",
      websocket: webSocketLimits,
    }),
  );
  const server = Context.get(http, HttpServer.HttpServer);
  const { address } = server;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("The test server has no port");
  return { server, origin: `http://127.0.0.1:${address.port}` };
});

interface ServeOptions {
  /** The grants of every member now; those of an instance admin by default. */
  readonly permissions?: () => ReadonlyArray<PermissionGrant>;
  /** The operations that the loaded plugins declare; none by default. */
  readonly plugins?: Layer.Layer<PluginOperations> | Layer.Layer<never>;
  /** Changes how the instance reads its members and tokens. */
  readonly wrapStore?: (store: AuthStore["Service"]) => AuthStore["Service"];
  /** Where the instance stores members' computers; in memory by default. */
  readonly computers?: Layer.Layer<ComputerStore>;
}

/** An instance on a local port, with the members alice and bob and a real `/api/computers/link`. */
export const serveWith = Effect.fn("test.serve")(function* ({
  permissions,
  plugins = Layer.empty,
  wrapStore,
  computers = memoryComputerStoreLayer,
}: ServeOptions) {
  const fs = yield* FileSystem.FileSystem;
  const sources = yield* fs.makeTempDirectoryScoped({ prefix: "usine-instance-sources-" });
  yield* fs.writeFileString(`${sources}/README.md`, "The code word is heron.\n");
  const services = yield* authFixture([alice, bob], alice, permissions, wrapStore);
  const opened: Array<string> = [];
  const approvals: Array<RunId> = [];
  const requested: Array<string> = [];
  const operator = Layer.mock(Operator)({
    viewer: testViewer(),
    overview: Effect.succeed(
      ReadyOverview.make({
        projects: [],
        loops: [],
        needsYou: [],
        dismissedNeeds: [],
        webPages: "all",
      }),
    ),
    approve: (runId) => Effect.sync(() => approvals.push(runId)),
    resolveWrite: (request) =>
      Effect.succeed({
        target: CallTarget.make("run run-1"),
        scope: alpha,
        permission: "operate" as const,
        request,
      }),
  });
  const editor = Layer.mock(ConfigurationEditor)({});
  const loaded = yield* instance;
  const stores = yield* Layer.build(
    Layer.mergeAll(memoryConversationStoreLayer, memoryPermissionStoreLayer, computers),
  );
  const conversations = conversationsLayer.pipe(
    Layer.provideMerge(Layer.merge(permissionsLayer, computersLayer)),
    Layer.provide(Layer.merge(turnAccessLayer, actingCallsLayer)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeedContext(stores),
        SupervisorHandover.layer(),
        operator,
        editor,
        changeBusLayer,
        // The instance opens no harness session and sends no HTTP request for these turns.
        Layer.mock(Harnesses)({ catalog }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.die(new Error(`The instance requested ${request.url}`));
          }),
        ),
        Layer.succeed(CurrentInstance, fixedInstance(loaded)),
        Layer.succeed(Authentication, services.authentication),
        Layer.succeed(SupervisorPlacement, instancePlacement(opened)),
        Layer.succeed(SupervisorSourceTrees)({
          prepare: (repositories) =>
            Effect.succeed(
              repositories.map((name) =>
                SupervisorSource.make({
                  repository: name,
                  revision,
                  directory: sources,
                }),
              ),
            ),
        }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    Layer.orDie,
  );
  const { server, origin } = yield* localServer;
  const listener = yield* startupListener("0.0.0-test").pipe(
    Effect.provideService(HttpServer.HttpServer, server),
  );
  yield* Layer.build(
    serverLayer(
      operator,
      undefined,
      listener,
      services,
      plugins,
      Layer.empty,
      undefined,
      conversations,
    ).pipe(Layer.provide(apiCatalogs)),
  );
  yield* listener.started;

  /** Returns an API client that sends the credential `secret`. */
  const clientWith = (secret: Redacted.Redacted<string>) =>
    HttpApiClient.make(OperatorApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(secret)),
      baseUrl: origin,
    });
  /** Signs `member` in on a device, and returns its token and an API client that uses it. */
  const signIn = Effect.fn(function* (member: Member) {
    const issued = yield* services.authentication.issueDevice(member, {
      name: TokenName.make(`${member.login}'s laptop`),
    });
    const client = yield* clientWith(issued.secret);
    return { token: issued.secret, client };
  });
  return { origin, clientWith, signIn, opened, approvals, requested, services, sources };
});

export const serve = serveWith({});

export type Client = Effect.Success<ReturnType<Effect.Success<typeof serve>["signIn"]>>["client"];

export const text = (body: string) => ({
  body: MessageBody.make(body),
  format: defaultFormat,
  reply: { format: defaultFormat },
});

/** Reads the conversation until `done` accepts it. */
export const until = Effect.fn(function* (
  client: Client,
  conversation: ConversationId,
  done: (record: typeof ConversationView.Type) => boolean,
) {
  const deadline = (yield* Clock.currentTimeMillis) + 20_000;
  while (true) {
    const record = yield* client.conversation.conversation({ params: { conversation } });
    if (done(record)) return record;
    const states = record.turns.map(({ state }) => state._tag);
    const now = yield* Clock.currentTimeMillis;
    assert.isBelow(
      now,
      deadline,
      `the conversation's turns: ${Inspectable.toStringUnknown(states)}`,
    );
    yield* Effect.sleep("25 millis");
  }
});

/** Reads the conversation until its last turn is `state`. */
export const untilState = (client: Client, conversation: ConversationId, state: string) =>
  until(client, conversation, ({ turns }) => turns.at(-1)?.state._tag === state);

const optionalText = Schema.optionalKey(Schema.String);
const LogEntry = Schema.fromJsonString(
  Schema.Struct({
    thread: optionalText,
    id: optionalText,
    sandbox: optionalText,
    environment: Schema.Array(Schema.String).pipe(Schema.optionalKey),
    prompt: optionalText,
    sandboxPolicy: Schema.optionalKey(Schema.Json),
    tool: optionalText,
    pid: Schema.optionalKey(Schema.Int),
    result: Schema.optionalKey(Schema.Json),
  }),
);

/** The entry of the `usine` command. */
export const CLI = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
/** The scripted Codex, which Node.js runs. */
export const CODEX = fileURLToPath(new URL("../fixtures/codex.mjs", import.meta.url));

/**
 * A member's computer: a home folder with a scripted Codex, on which `usine computer` can run, and
 * whose `HOME` is a link to it. The path of the link is the start of the folder's own path. Its
 * `PATH` has another Codex and Claude Code, which only note that they ran.
 */
export const computer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const made = yield* fs.makeTempDirectoryScoped({ prefix: "usine-computer-" });
  // On macOS, the temporary folder is behind a link, which gives the home folder a third path.
  const root = yield* fs.realPath(made);
  const home = `${root}/link-real`;
  const linkedHome = `${root}/link`;
  yield* fs.makeDirectory(home);
  yield* fs.symlink(home, linkedHome);
  const codex = `${home}/codex`;
  yield* fs.writeFileString(codex, `#!/bin/sh\nexec "${process.execPath}" "${CODEX}" "$@"\n`);
  yield* fs.chmod(codex, 0o755);
  const programs = `${home}/programs`;
  yield* fs.makeDirectory(programs);
  for (const harness of ["claude", "codex"]) {
    const other = `${programs}/${harness}`;
    yield* fs.writeFileString(other, `#!/bin/sh\necho ${harness} >> "${home}/others"\nexit 1\n`);
    yield* fs.chmod(other, 0o755);
  }
  const searched = Config.String("PATH").pipe(Effect.map((path) => `${programs}:${path}`));

  /** Starts `usine computer`, with model API keys in its environment. */
  const start = Effect.fn(function* (
    origin: string,
    token: Redacted.Redacted<string>,
    flags: ReadonlyArray<string> = [],
  ) {
    const parent = yield* Effect.scope;
    const scope = yield* Scope.fork(parent);
    const path = yield* searched;
    const input = yield* Deferred.make<void>();
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            CLI,
            "computer",
            origin,
            "--id",
            laptopId,
            "--name",
            "Ada's laptop",
            "--codex",
            codex,
            "--data",
            `${home}/data`,
            ...flags,
          ],
          {
            cwd: home,
            env: {
              HOME: linkedHome,
              PATH: path,
              ANTHROPIC_API_KEY: "sk-ant-not-for-the-harness",
              OPENAI_API_KEY: "sk-not-for-the-harness",
            },
            extendEnv: false,
            stdin: Stream.make(new TextEncoder().encode(`${Redacted.value(token)}\n`)).pipe(
              Stream.concat(Deferred.await(input).pipe(Stream.fromEffect, Stream.drain)),
            ),
          },
        ),
      )
      .pipe(Scope.provide(scope));
    const errors = yield* Deferred.make<string>();
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.flatMap((output) => Deferred.succeed(errors, output)),
      Effect.forkIn(scope),
    );
    return {
      /** The lines of standard output, as they come. */
      lines: handle.stdout.pipe(Stream.decodeText(), Stream.splitLines),
      /** Closes standard input, as the end of the app that started the process does. */
      closeInput: Deferred.succeed(input, undefined),
      /** Ends the process as a crash does. */
      kill: Effect.ignore(handle.kill({ killSignal: "SIGKILL" })).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
      ),
      /** The exit code and the standard error of a process that ends by itself. */
      ended: Effect.all([handle.exitCode, Deferred.await(errors)]),
    };
  });
  /**
   * Runs `usine computer <args>` with the agents of `scripts`, or the scripted Codex, and returns its
   * exit code and output.
   */
  const run = Effect.fn(function* (
    args: ReadonlyArray<string>,
    scripts: Partial<Record<"claude" | "codex", string>> = {},
  ) {
    const path = yield* searched;
    const flags = ["--codex", codex];
    for (const [harness, script] of Object.entries(scripts)) {
      const binary = `${home}/other-${harness}`;
      yield* fs.writeFileString(binary, `#!/bin/sh\n${script}\n`);
      yield* fs.chmod(binary, 0o755);
      if (harness === "codex") flags[1] = binary;
      else flags.push(`--${harness}`, binary);
    }
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", CLI, "computer", ...args].concat([
          ...flags,
          "--data",
          `${home}/data`,
        ]),
        { cwd: home, env: { HOME: home, PATH: path, DISPLAY: ":7" }, extendEnv: false },
      ),
    );
    const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(Stream.decodeText(), Stream.mkString);
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, text(handle.stdout), text(handle.stderr)],
      { concurrency: "unbounded" },
    );
    return { code, stdout, stderr };
  }, Effect.scoped);
  /** What the scripted Codex logged, without its passive checks. */
  const log = Effect.gen(function* () {
    const file = `${home}/codex.log`;
    if (!(yield* fs.exists(file))) return [];
    const lines = yield* fs.readFileString(file);
    // Codex can be writing now: the file can still be empty, or end in a part of an entry.
    return yield* Effect.forEach(lines.split("\n").slice(0, -1), (line) =>
      Schema.decodeEffect(LogEntry)(line),
    );
  });
  /** The agents that ran from `PATH`, once for each run. */
  const others = fs.readFileString(`${home}/others`).pipe(
    Effect.map((lines) => lines.trim().split("\n")),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<Array<string>>([])),
  );
  /** Has the scripted Codex remove its saved threads. */
  const forget = fs.writeFileString(`${home}/forgotten`, "");
  return { root, start, run, log, others, forget };
});

/** Waits until the member's computer is connected. */
export const connected = Effect.fn(function* (client: Client) {
  while (true) {
    const { computers } = yield* client.computer.computers();
    const [found] = computers;
    if (found?.connected === true) return found;
    yield* Effect.sleep("25 millis");
  }
}, Effect.timeout("30 seconds"));

/** A computer whose turns wait for a check that never ends, which `checking` runs first. */
export const waitingPlace = (
  inspect: TurnPlace["seats"]["inspect"],
  checking: Effect.Effect<unknown> = Effect.void,
) =>
  ({
    seats: {
      inspect,
      brainUnavailable: () => Effect.andThen(checking, Effect.never),
      open: () => Effect.die("No turn passes its check"),
    },
    downloads: { hold: () => Effect.die("No turn passes its check") },
    instance: { attachment: () => Effect.die("No turn passes its check") },
    homes: [],
  }) satisfies TurnPlace;

/** The instance's request to open a turn `id`, in a conversation of its own. */
export const openSeat = (id: string): TurnRequest => ({
  _tag: "OpenSeat",
  turn: TurnId.make(id),
  conversation: ConversationId.make(`conversation-${id}`),
  session: AgentSessionId.make(`conversation-${id}`),
  brain,
  sources: [],
  attachments: [],
  saved: Option.none(),
});

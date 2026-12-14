// @module-tag timing
import { NodeCrypto, NodeFileSystem, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ExecShell } from "@usine/agents/child-host";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import type { Start } from "@usine/agents/harness/contract";
import { Harnesses } from "@usine/agents/harness/registry";
import type { HarnessRuntime, ProbeTarget } from "@usine/agents/harness/node";
import { WorkingDirectory } from "@usine/agents/runtime";
import {
  runSupervisorTurn,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorSource,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import {
  GitHubUserId,
  InstanceScope,
  PermissionGrant,
  permits,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { HarnessReady } from "@usine/core/agent/capability";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { ChangeBus, changeBusLayer, type ScopedChange } from "@usine/core/changes";
import {
  PostedWithSession,
  turnGrants,
  AnchorKind,
  AnchorReference,
  defaultFormat,
  MessageBody,
  isAttachedMessage,
  MessageSequence,
  type Turn,
  TurnMember,
  TurnSource,
} from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Option,
  Ref,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { Toolkit } from "effect/ai";
import { ChildProcessSpawner } from "effect/process";
import { TurnAccess, TurnAccessError, type TurnRequests } from "../../src/conversation/access.ts";
import {
  type ConversationRequest,
  Conversations,
  conversationsLayer,
  SupervisorSetupRequired,
} from "../../src/conversation/conversations.ts";
import { memoryConversationStoreLayer } from "../../src/conversation/memory.ts";
import { ActingCalls } from "../../src/conversation/permissions/acting.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { Permissions, permissionsLayer } from "../../src/conversation/permissions/permissions.ts";
import { PermissionStore } from "../../src/conversation/permissions/store.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import { supervisorPlacementLayer } from "../../src/supervisor-placement.ts";
import { SupervisorSourceTrees } from "../../src/supervisor-sandbox.ts";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { fixedInstance, fixedInstanceLayer } from "../support/current-instance.ts";
import { brain, script, type Script, scriptedHarness } from "./harness.ts";

const project = ProjectScope.make({ project: ProjectId.make("factory") });
const ada = TurnMember.make({ id: GitHubUserId.make(7), login: OperatorLogin.make("ada") });
const grace = TurnMember.make({ id: GitHubUserId.make(8), login: OperatorLogin.make("grace") });
const operator = [
  PermissionGrant.make({ permission: "read", scope: project }),
  PermissionGrant.make({ permission: "operate", scope: project }),
];
const viewer = [PermissionGrant.make({ permission: "read", scope: project })];
const as = (member: TurnMember) => ({ member, credential: PostedWithSession.make({}) });
type Settings = NonNullable<(typeof UsineConfig.Encoded)["settings"]>;

const instance = (settings: Settings) =>
  Effect.map(
    Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: [{ name: "acme/app" }],
      projects: [{ id: "factory", name: "Factory", repositories: ["acme/app"] }],
      settings,
    }),
    (config) =>
      LoadedInstance.make({
        config,
        agents: [],
        invalidAgents: [],
        loops: [],
        quarantinedLoops: [],
        warnings: [],
      }),
  ).pipe(Effect.orDie);

/** The commit that every turn reads of each repository. */
const head = CommitSha.make("0123456789abcdef0123456789abcdef01234567");

const container = { runtime: "docker", name: "test-container" };
const seat = SupervisorSeat.make({
  host: Object.assign(
    ExecShell.make({
      destination: "test-container",
      container,
      transport: { run: () => Effect.die("The scripted harness runs no command") },
    }),
    { container },
  ),
  worker: WorkerName.make("orchestrator"),
  cwd: WorkingDirectory.make("/conversation"),
  environment: {},
  credential: "gateway",
  restored: true,
});

const available: SupervisorPlacementService = {
  kind: "container",
  tools: "read",
  refusal: () => Option.none(),
  unavailable: Effect.succeedNone,
  checked: Effect.succeedNone,
  brainUnavailable: () => Effect.succeedNone,
  open: () => Effect.succeed(seat),
  save: () => Effect.void,
};

type ObservedTurn = { message: string; seat: SupervisorSeat; outcomes: TurnRequests["outcomes"] };

/** Runs the scripted tool calls before the harness replies, unless the poster lost access. */
const access = (
  grants: Ref.Ref<ReadonlyArray<PermissionGrant>>,
  refused: Ref.Ref<Option.Option<string>>,
  calls: Ref.Ref<ReadonlyArray<OperationCall>>,
  observed: Array<ObservedTurn>,
) =>
  Layer.succeed(TurnAccess)({
    open: (_member, _credential, scope, requests) =>
      Effect.gen(function* () {
        const refusal = yield* Ref.get(refused);
        if (Option.isSome(refusal)) return yield* TurnAccessError.make({ message: refusal.value });
        const current = yield* Ref.get(grants);
        return {
          posterGrants: current,
          grants: turnGrants(scope, current),
          needsYou: ['{"_tag":"ApprovalNeed","runId":"run-1"}'],
          needsTotal: 3,
          run: (turn, observe) =>
            Effect.gen(function* () {
              const { message, seat } = turn;
              observed.push({ message, seat, outcomes: requests.outcomes });
              const pending = yield* Ref.getAndSet(calls, []);
              yield* Effect.forEach(pending, (call, index) =>
                requests.call(call, Option.some(`call-${index}`)).pipe(Effect.orDie),
              );
              return yield* runSupervisorTurn(turn, Toolkit.empty, observe);
            }),
        };
      }),
  });

interface Setup {
  readonly scripts: Array<Script>;
  readonly settings?: Settings;
  readonly sandbox?: SupervisorPlacementService;
  /** Records the change notices instead of a change bus, when given. */
  readonly published?: Array<ScopedChange>;
  /** The directory that holds each repository's exported source; `/sources` by default. */
  readonly sources?: string;
}

/** Runs each allowed call as a success, records it, and gives each member `grants`. */
const acting = (grants: Ref.Ref<ReadonlyArray<PermissionGrant>>, ran: Array<OperationCall>) =>
  Layer.succeed(ActingCalls)({
    access: () =>
      Effect.map(Ref.get(grants), (current) => ({
        permits: ({ permission, scope }) => permits(current, permission, scope),
      })),
    run: (_actor, call) =>
      Effect.sync(() => {
        ran.push(call);
        return { _tag: "Succeeded" as const, result: '{"ok":true}' };
      }),
  });

/**
 * The conversations of one orchestrator process on `store`, with a scripted harness. Building it
 * again on the same store is a restart.
 */
const conversations = (store: Layer.Layer<ConversationStore | PermissionStore>, setup: Setup) =>
  Effect.gen(function* () {
    const starts: Array<Start> = [];
    const observed: Array<ObservedTurn> = [];
    const ran: Array<OperationCall> = [];
    const grants = yield* Ref.make<ReadonlyArray<PermissionGrant>>(operator);
    const refused = yield* Ref.make(Option.none<string>());
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const loaded = yield* instance(setup.settings ?? { supervisor: brain });
    const current = yield* Ref.make(loaded);
    const layer = conversationsLayer.pipe(
      Layer.provideMerge(permissionsLayer),
      Layer.provide(
        Layer.mergeAll(
          store,
          access(grants, refused, calls, observed),
          acting(grants, ran),
          scriptedHarness(setup.scripts, starts),
          Layer.succeed(CurrentInstance)({ ...fixedInstance(loaded), get: Ref.get(current) }),
          Layer.succeed(SupervisorSourceTrees)({
            prepare: (repositories) =>
              Effect.succeed(
                repositories.map((repository) =>
                  SupervisorSource.make({
                    repository,
                    revision: head,
                    directory: `${setup.sources ?? "/sources"}/${repository}`,
                  }),
                ),
              ),
          }),
          setup.published === undefined
            ? changeBusLayer
            : Layer.succeed(ChangeBus, {
                publish: (changes) =>
                  Effect.sync(() => {
                    setup.published?.push(...changes);
                  }),
                open: Effect.die("The test reads no change notices"),
              }),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provide(Layer.succeed(SupervisorPlacement, setup.sandbox ?? available)),
    );
    return { layer, starts, grants, refused, calls, observed, ran, current };
  });

const logFile = { name: "logs.txt", mediaType: "text/plain", data: new Uint8Array([97]) };

const message = (text: string) => ({
  body: MessageBody.make(text),
  format: defaultFormat,
  reply: defaultFormat,
});
const request = (text: string): ConversationRequest => ({
  scope: project,
  anchor: Option.some({
    kind: AnchorKind.make("map-pin/v9"),
    reference: AnchorReference.make("tile 4:7"),
  }),
  title: Option.none(),
  message: message(text),
  uploads: [],
});

/** Waits until the stored conversation satisfies `done`. */
const until = (
  conversation: Parameters<Conversations["Service"]["read"]>[0],
  done: (turns: ReadonlyArray<Turn>) => boolean,
) =>
  Effect.gen(function* () {
    const service = yield* Conversations;
    while (true) {
      const record = yield* service.read(conversation);
      if (done(record.turns)) return record;
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("5 seconds"), Effect.orDie);

/** One in-memory store; layers built on it again share its records, as a restart does. */
const memoryStore = Effect.map(
  Layer.build(Layer.merge(memoryConversationStoreLayer, memoryPermissionStoreLayer)),
  (context) => Layer.succeedContext(context),
);

/** Waits until the conversation has stored `count` events. */
const eventsStored = (
  conversation: Parameters<Conversations["Service"]["read"]>[0],
  count: number,
) =>
  Effect.gen(function* () {
    const service = yield* Conversations;
    while (true) {
      const events = yield* service.events(conversation, 0, 100);
      if (events.length >= count) return;
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("5 seconds"), Effect.orDie);

const states = (turns: ReadonlyArray<Turn>) => turns.map(({ state }) => state._tag);
const asOperator = Effect.provideService(RequestPermissions, operator);

describe("conversations with the supervisor", () => {
  it.live(
    "sends the files of each message on open and resume and rejects forged or foreign references",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer, starts } = yield* conversations(store, {
          scripts: [script("one"), script("two"), script("other")],
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const image = {
            name: "shot.png",
            mediaType: "image/png",
            data: new Uint8Array([0, 255]),
          };
          const first = yield* service.start({ ...request("Look"), uploads: [image] }, as(ada));
          const id = first.conversation.id;
          const body = first.messages[0]?.body;
          assert(isAttachedMessage(body));
          assert.strictEqual(body.text, "Look");
          const file = yield* service.attachment(id, body.attachments[0].id);
          assert.deepStrictEqual(file.data, image.data);
          yield* until(id, (turns) => turns[0]?.state._tag === "Succeeded");
          const viewerOnly = Effect.provideService(RequestPermissions, viewer);
          const denied = yield* service.upload(id, logFile).pipe(viewerOnly, Effect.flip);
          assert.strictEqual(denied._tag, "AccessDenied");
          const hidden = yield* service
            .attachment(id, file.reference.id)
            .pipe(Effect.provideService(RequestPermissions, []), Effect.flip);
          assert.strictEqual(hidden._tag, "ConversationNotFound");
          const ref = yield* service.upload(id, logFile);
          const follow = (attachment: typeof ref) => ({
            ...message("Read"),
            body: MessageBody.make({ text: "Read", attachments: [attachment] }),
          });
          const referenced = yield* service
            .start({ ...request("Read"), message: follow(ref) }, as(ada))
            .pipe(Effect.flip);
          assert.strictEqual(referenced._tag, "InvalidAttachment");
          for (const forged of [
            { ...ref, name: "other.txt" },
            { ...ref, mediaType: "image/png" },
            { ...ref, size: ref.size + 1 },
          ]) {
            const refused = yield* service.post(id, follow(forged), as(ada)).pipe(Effect.flip);
            assert.strictEqual(refused._tag, "InvalidAttachment");
          }
          yield* service.post(id, follow(ref), as(ada));
          yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
          assert.deepStrictEqual(
            starts.map((start) => [
              start._tag,
              start.attachments.map(({ type, name, data }) => ({ type, name, data })),
            ]),
            [
              ["StartPrompt", [{ type: "image", name: image.name, data: image.data }]],
              ["StartResume", [{ type: "file", name: logFile.name, data: logFile.data }]],
            ],
          );
          const other = yield* service.start(request("Hello"), as(ada));
          const foreign = yield* service
            .post(other.conversation.id, follow(ref), as(ada))
            .pipe(Effect.flip);
          assert.strictEqual(foreign._tag, "InvalidAttachment");
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("refuses a first message when separate uploads together exceed 2 MiB", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      const full = { ...logFile, name: "full.txt", data: new Uint8Array(2 * 1024 * 1024) };
      const refused = yield* Conversations.use((service) =>
        service.start({ ...request("Read"), uploads: [full, logFile] }, as(ada)),
      ).pipe(asOperator, Effect.provide(layer), Effect.flip);
      assert.strictEqual(refused._tag, "InvalidAttachment");
    }).pipe(Effect.scoped),
  );

  it.live("uses the current admin persona across conversations and replaces it on resume", () =>
    Effect.gen(function* () {
      const first = "# Reviews\nAsk the owner before merging.";
      const next = "Check the queue before reviewing.";
      const store = yield* memoryStore;
      const { layer, observed, current } = yield* conversations(store, {
        scripts: [script("one"), script("two"), script("three"), script("four")],
        settings: { supervisor: brain, supervisor_persona: first },
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("What is ready?"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const edited = yield* instance({ supervisor: brain, supervisor_persona: next });
        yield* Ref.set(current, edited);
        yield* service.post(conversation.id, message("And now?"), as(ada));
        yield* until(conversation.id, (turns) => turns[1]?.state._tag === "Succeeded");
        const other = yield* service.start(request("What needs me?"), as(grace));
        yield* until(other.conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const cleared = yield* instance({ supervisor: brain });
        yield* Ref.set(current, cleared);
        yield* service.post(conversation.id, message("Check again."), as(ada));
        yield* until(conversation.id, (turns) => turns[2]?.state._tag === "Succeeded");
        const prompts = observed.map(({ message }) => message);
        const trusted = prompts.map((prompt) => prompt.split("<usine-data>")[0]);
        assert.include(trusted[0], first);
        assert.include(trusted[1], next);
        assert.notInclude(prompts[1], first);
        assert.include(trusted[2], next);
        assert.notInclude(prompts[3], next);
        assert.include(trusted[3], "The instance admin has set no supervisor persona.");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("queues a message posted during a running turn and runs it after", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const store = yield* memoryStore;
      const { layer, starts } = yield* conversations(store, {
        scripts: [script("first answer", Option.some(gate)), script("second answer")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const started = yield* service.start(request("What needs me?"), as(ada));
        const id = started.conversation.id;
        yield* until(id, (turns) => turns[0]?.state._tag === "Running");
        const posted = yield* service.post(id, message("And then?"), as(grace));
        assert.strictEqual(posted.turn.state._tag, "Queued");
        assert.deepStrictEqual(posted.turn.credential, PostedWithSession.make({}));
        const waiting = yield* service.read(id);
        assert.deepStrictEqual(states(waiting.turns), ["Running", "Queued"]);
        yield* Deferred.succeed(gate, undefined);
        const done = yield* until(id, (turns) =>
          turns.every(({ state }) => state._tag === "Succeeded"),
        );
        assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
          done.messages.map(({ role, body }) => [role, body]),
          [
            ["member", "What needs me?"],
            ["member", "And then?"],
            ["supervisor", "first answer"],
            ["supervisor", "second answer"],
          ],
        );
        assert.deepStrictEqual(
          done.messages.flatMap((stored) => (stored.role === "supervisor" ? [stored.sources] : [])),
          [0, 1].map(() => [
            TurnSource.make({ repository: RepositoryName.make("acme/app"), revision: head }),
          ]),
        );
        assert.deepStrictEqual(
          done.turns.map(({ member }) => member.login),
          ["ada", "grace"],
        );
        assert.deepStrictEqual(
          starts.map(({ _tag }) => _tag),
          ["StartPrompt", "StartResume"],
        );
        const events = yield* service.events(id, 0, 100);
        assert.deepStrictEqual(
          events.map(({ sequence }) => sequence),
          events.map((_, index) => index + 1),
        );
        assert.deepStrictEqual(
          events.flatMap(({ event }) => (event._tag === "TextOutput" ? [event.text] : [])),
          ["Working on: first answer", "Working on: second answer"],
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  for (const [name, refuse] of [
    [
      "fails a queued turn whose poster can no longer operate on the scope",
      ({ grants }: { readonly grants: Ref.Ref<ReadonlyArray<PermissionGrant>> }) =>
        Ref.set(grants, viewer),
    ],
    [
      "fails a queued turn whose posting token was revoked",
      ({ refused }: { readonly refused: Ref.Ref<Option.Option<string>> }) =>
        Ref.set(refused, Option.some("The token that posted this message was revoked.")),
    ],
  ] as const)
    it.live(name, () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const gate = yield* Deferred.make<void>();
        const setup = yield* conversations(store, {
          scripts: [script("first answer", Option.some(gate))],
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const started = yield* service.start(request("First"), as(ada));
          const id = started.conversation.id;
          yield* until(id, (turns) => turns[0]?.state._tag === "Running");
          yield* service.post(id, message("Second"), as(ada));
          yield* refuse(setup);
          yield* Deferred.succeed(gate, undefined);
          const done = yield* until(id, (turns) => turns[1]?.state._tag === "Failed");
          const failed = done.turns[1]?.state;
          assert.deepStrictEqual(
            failed?._tag === "Failed" && failed.failure._tag === "TurnError"
              ? failed.failure.message
              : failed?._tag,
            name.includes("revoked")
              ? "The token that posted this message was revoked."
              : "ada can no longer operate on project factory, so the turn didn't run.",
          );
          assert.deepStrictEqual(
            done.messages.map(({ role }) => role),
            ["member", "member", "supervisor"],
          );
        }).pipe(asOperator, Effect.provide(setup.layer));
      }).pipe(Effect.scoped),
    );

  it.live("fails a turn that was running at a restart and runs the queued one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, { scripts: [script("lost", Option.some(never))] });
      const first = yield* Scope.make();
      const running = yield* Layer.buildWithScope(before.layer, first);
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const started = yield* service.start(request("Long question"), as(ada));
        yield* until(started.conversation.id, (turns) => turns[0]?.state._tag === "Running");
        yield* service.post(started.conversation.id, message("Queued question"), as(ada));
        // The usage report reaches the store before the process stops.
        yield* eventsStored(started.conversation.id, 3);
        return started.conversation.id;
      }).pipe(asOperator, Effect.provideContext(running));
      yield* Scope.close(first, Exit.void);
      const stored = yield* Effect.service(ConversationStore).pipe(
        Effect.flatMap((current) => current.get(id)),
        Effect.provide(store),
      );
      assert.deepStrictEqual(
        Option.map(stored, ({ turns }) => states(turns)),
        Option.some(["Running", "Queued"]),
      );
      const after = yield* conversations(store, { scripts: [script("answered after restart")] });
      yield* Effect.gen(function* () {
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        const interrupted = done.turns[0]?.state;
        assert.strictEqual(interrupted?._tag, "Failed");
        if (interrupted?._tag === "Failed") {
          assert.strictEqual(interrupted.failure._tag, "Interrupted");
          assert.deepStrictEqual(
            Option.map(interrupted.usage, ({ totalTokens }) => totalTokens),
            Option.some(40),
          );
        }
        assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
          done.messages.map(({ role, body }) => [role, body]),
          [
            ["member", "Long question"],
            ["member", "Queued question"],
            ["supervisor", "answered after restart"],
          ],
        );
      }).pipe(asOperator, Effect.provide(after.layer));
      assert.deepStrictEqual(
        after.starts.map(({ _tag }) => _tag),
        ["StartPrompt"],
      );
    }).pipe(Effect.scoped),
  );

  it.live("fails a turn whose run dies, logs the defect, and runs the queued turn", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const gate = yield* Deferred.make<void>();
      const errors: Array<ReadonlyArray<unknown>> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(Array.isArray(message) ? message : [message]);
      });
      const { layer } = yield* conversations(store, {
        scripts: [{ ...script("never sent", Option.some(gate)), dies: true }, script("answered")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const started = yield* service.start(request("First"), as(ada));
        const id = started.conversation.id;
        yield* until(id, (turns) => turns[0]?.state._tag === "Running");
        yield* service.post(id, message("Second"), as(ada));
        yield* Deferred.succeed(gate, undefined);
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        const died = done.turns[0];
        assert.deepStrictEqual(
          died?.state._tag === "Failed" && died.state.failure._tag === "TurnError"
            ? died.state.failure.message
            : died?.state._tag,
          "The supervisor stopped on an unexpected error. The orchestrator log has the cause.",
        );
        assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
          done.messages.map(({ role, body }) => [role, body]),
          [
            ["member", "First"],
            ["member", "Second"],
            ["supervisor", "answered"],
          ],
        );
        const logged = errors.find(([text]) => text === "Supervisor turn died");
        const fields = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ turn: Schema.String, defect: Schema.String, message: Schema.String }),
        )(logged?.[1]);
        assert.deepStrictEqual(fields, {
          turn: died?.id ?? "",
          defect: "SchemaError",
          message: "Expected JSON value",
        });
        assert.notInclude(
          errors.map(([text]) => text),
          "Conversation worker stopped",
        );
      }).pipe(asOperator, Effect.provide(layer), Effect.withLogger(logger));
    }).pipe(Effect.scoped),
  );

  it.live("cancels a running turn and keeps its events, and cancels a queued one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const { layer } = yield* conversations(store, {
        scripts: [script("never", Option.some(never)), script("unused")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const started = yield* service.start(request("Long question"), as(ada));
        const id = started.conversation.id;
        yield* until(id, (turns) => turns[0]?.state._tag === "Running");
        const queued = yield* service.post(id, message("Never mind"), as(ada));
        const canceledQueued = yield* service.cancel(id, queued.turn.id, ada.login);
        assert.strictEqual(canceledQueued.state._tag, "Canceled");
        yield* eventsStored(id, 3);
        const running = started.turns[0];
        if (running === undefined) return assert.fail("The conversation has no turn");
        const canceled = yield* service.cancel(id, running.id, grace.login);
        assert.strictEqual(canceled.state._tag, "Canceled");
        if (canceled.state._tag === "Canceled") {
          assert.strictEqual(canceled.state.by, "grace");
          assert.isTrue(Option.isSome(canceled.state.startedAt));
          assert.deepStrictEqual(
            Option.map(canceled.state.usage, ({ totalTokens }) => totalTokens),
            Option.some(50),
          );
        }
        const record = yield* service.read(id);
        assert.deepStrictEqual(states(record.turns), ["Canceled", "Canceled"]);
        const events = yield* service.events(id, 0, 10);
        assert.deepStrictEqual(
          events.map(({ event }) => event._tag),
          ["SessionStarted", "TextOutput", "SessionTokensUpdated"],
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live(
    "lets a viewer read a project conversation, mark it read, and refuses the viewer's post",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer } = yield* conversations(store, { scripts: [script("ok")] });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const started = yield* service.start(request("Hello"), as(ada)).pipe(asOperator);
          const id = started.conversation.id;
          const asViewer = Effect.provideService(RequestPermissions, viewer);
          const read = yield* service.read(id).pipe(asViewer);
          assert.strictEqual(read.conversation.id, id);
          const outsider = Effect.provideService(RequestPermissions, []);
          const list = service.list(Option.none(), Option.some(grace.id)).pipe(asViewer);
          assert.deepStrictEqual(
            (yield* list).map(({ conversation, unread }) => [conversation.id, unread]),
            [[id, Option.some(true)]],
          );
          const visible = yield* service.unreadCount(grace.id).pipe(asViewer);
          const restricted = yield* service.unreadCount(grace.id).pipe(outsider);
          assert.strictEqual(visible, 1);
          assert.strictEqual(restricted, 0);
          const marker = yield* service
            .markRead(id, MessageSequence.make(99), grace.id)
            .pipe(asViewer);
          assert.strictEqual(marker.through, 1);
          const afterRead = yield* list;
          assert.deepStrictEqual(afterRead[0]?.unread, Option.some(false));
          const refused = yield* service
            .post(id, message("Me too"), as(grace))
            .pipe(asViewer, Effect.flip);
          assert.strictEqual(refused._tag, "AccessDenied");
          const hidden = yield* service.read(id).pipe(outsider, Effect.flip);
          assert.strictEqual(hidden._tag, "ConversationNotFound");
          const none = yield* service.list(Option.none(), Option.none()).pipe(outsider);
          assert.deepStrictEqual(none, []);
          const unmarked = yield* service
            .markRead(id, MessageSequence.make(1), grace.id)
            .pipe(outsider, Effect.flip);
          assert.strictEqual(unmarked._tag, "ConversationNotFound");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live(
    "fails an answered turn whose state wasn't saved, and starts a new session without state",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const lost =
          "The conversation's home is larger than supervisor_limits.conversation_size_mib (128 MiB), so usine kept the state that the previous turn saved";
        const saves = yield* Ref.make(0);
        const opened = yield* Ref.make(0);
        const sandbox: SupervisorPlacementService = {
          ...available,
          // The second turn finds no saved state, as after the removal of an old image.
          open: () =>
            Ref.updateAndGet(opened, (count) => count + 1).pipe(
              Effect.map((count) => SupervisorSeat.make({ ...seat, restored: count === 1 })),
            ),
          save: () =>
            Ref.updateAndGet(saves, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 2
                  ? Effect.fail(SupervisorUnavailable.make({ message: lost }))
                  : Effect.void,
              ),
            ),
        };
        const { layer, starts } = yield* conversations(store, {
          scripts: [script("first answer"), script("unsaved answer")],
          sandbox,
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const started = yield* service.start(request("First"), as(ada));
          const id = started.conversation.id;
          yield* until(id, (turns) => turns[0]?.state._tag === "Succeeded");
          yield* service.post(id, message("Second"), as(ada));
          const done = yield* until(id, (turns) => turns[1]?.state._tag === "Failed");
          const failed = done.turns[1]?.state;
          assert.strictEqual(
            failed?._tag === "Failed" && failed.failure._tag === "TurnError"
              ? failed.failure.message
              : failed?._tag,
            lost,
          );
          assert.deepStrictEqual(
            done.messages.map(({ role }) => role),
            ["member", "supervisor", "member"],
          );
        }).pipe(asOperator, Effect.provide(layer));
        assert.deepStrictEqual(
          starts.map(({ _tag }) => _tag),
          ["StartPrompt", "StartPrompt"],
        );
      }).pipe(Effect.scoped),
  );

  it.live("runs an allowed call once and reports its outcome in the conversation's next turn", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const setup = yield* conversations(store, {
        scripts: [script("asked for a retry"), script("the run is retrying")],
        settings: { supervisor: brain, supervisor_persona: "Include run IDs in reports." },
      });
      yield* Ref.set(setup.calls, [
        OperationCall.make({
          operation: OperationName.make("retry"),
          summary: "Retry a failed run",
          arguments: { runId: "run-1" },
          target: CallTarget.make("run run-1"),
          scope: project,
          permission: "operate",
        }),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const started = yield* service.start(request("Retry run 1"), as(ada));
        const id = started.conversation.id;
        yield* until(id, (turns) => turns[0]?.state._tag === "Succeeded");
        const [waiting] = yield* permissions.ofConversation(id, Option.some(as(grace)));
        if (waiting === undefined) return assert.fail("The turn stored no request");
        assert.deepStrictEqual([waiting.request.state._tag, waiting.answerable], ["Waiting", true]);
        assert.isEmpty(setup.ran, "nothing runs before a member answers");
        const answered = yield* service.answer(id, waiting.request.id, "once", as(grace));
        assert.strictEqual(answered.state._tag, "Ran");
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual(
          done.messages.map(({ role }) => role),
          ["member", "supervisor", "usine", "supervisor"],
        );
        const [member, followUp] = setup.observed;
        assert(member !== undefined && followUp !== undefined);
        assert.deepStrictEqual(member.outcomes, []);
        assert.lengthOf(followUp.outcomes, 1);
        assert.strictEqual(followUp.outcomes[0]?.id, answered.id);
        assert.deepStrictEqual(followUp.outcomes[0]?.state, answered.state);
        const { message } = followUp;
        assert.include(message, "Include run IDs in reports.");
        assert.include(message, "Outcomes of the permission requests of the previous turn:");
        assert.include(message, '"answer":"allowed once","by":"grace","outcome":"ran"');
        const again = yield* service
          .answer(id, waiting.request.id, "deny", as(grace))
          .pipe(Effect.flip);
        assert.strictEqual(again._tag, "RequestAnswered");
        assert.lengthOf(setup.ran, 1, "the allowed call ran exactly once");
      }).pipe(asOperator, Effect.provide(setup.layer));
    }).pipe(Effect.scoped),
  );

  it.live("reports a request answered while its turn runs once the turn ends", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const gate = yield* Deferred.make<void>();
      const setup = yield* conversations(store, {
        scripts: [script("asked for a retry", Option.some(gate)), script("the run is retrying")],
      });
      yield* Ref.set(setup.calls, [
        OperationCall.make({
          operation: OperationName.make("retry"),
          summary: "Retry a failed run",
          arguments: { runId: "run-1" },
          target: CallTarget.make("run run-1"),
          scope: project,
          permission: "operate",
        }),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const started = yield* service.start(request("Retry run 1"), as(ada));
        const id = started.conversation.id;
        const waiting = yield* permissions.ofConversation(id, Option.none()).pipe(
          Effect.map(([entry]) => Option.fromUndefinedOr(entry)),
          Effect.flatMap(Effect.fromOption),
          Effect.retry(Schedule.spaced("5 millis")),
          Effect.timeout("5 seconds"),
          Effect.orDie,
        );
        yield* service.answer(id, waiting.request.id, "once", as(grace));
        const running = yield* service.read(id);
        assert.deepStrictEqual(states(running.turns), ["Running"]);
        yield* Deferred.succeed(gate, undefined);
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual(
          done.messages.map(({ role }) => role),
          ["member", "supervisor", "usine", "supervisor"],
        );
      }).pipe(asOperator, Effect.provide(setup.layer));
    }).pipe(Effect.scoped),
  );

  it.live("reports setup required and refuses messages without a sandbox or a supervisor", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const ready = yield* conversations(store, { scripts: [script("Hello")] });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Hello"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        return conversation.id;
      }).pipe(asOperator, Effect.provide(ready.layer));
      const missing = SupervisorUnavailable.make({ message: "Podman or Docker isn't installed" });
      const noSandbox: SupervisorPlacementService = {
        kind: "container",
        tools: "read",
        refusal: () => Option.none(),
        unavailable: Effect.succeedSome(missing),
        checked: Effect.succeedSome(missing),
        brainUnavailable: () => Effect.die("A sandbox that can't run checks no credential"),
        open: () => Effect.die("The test opens no sandbox"),
        save: () => Effect.die("The test opens no sandbox"),
      };
      const setups: ReadonlyArray<[Setup, string]> = [
        [{ scripts: [], sandbox: noSandbox }, "Podman or Docker isn't installed"],
        [{ scripts: [], settings: {} }, "No supervisor is configured. Set settings.supervisor."],
      ];
      for (const [setup, reason] of setups) {
        const { layer } = yield* conversations(store, setup);
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const status = yield* service.status;
          assert.deepStrictEqual(
            status._tag === "SupervisorSetupRequired" ? status.reason : status._tag,
            reason,
          );
          const refused = yield* service.start(request("Hello"), as(ada)).pipe(Effect.flip);
          assert.strictEqual(refused._tag, "SupervisorNotReady");
          const upload = yield* service.upload(id, logFile).pipe(Effect.flip);
          assert.strictEqual(upload._tag, "SupervisorNotReady");
          assert.strictEqual(upload.message, reason);
        }).pipe(asOperator, Effect.provide(layer));
      }
    }).pipe(Effect.scoped),
  );
  it.live(
    "reports setup required with the fix when the supervisor's provider has no credential",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const fix =
          "The supervisor's harness, claude, has no Anthropic credential on this orchestrator host. To fix it, connect Claude in Settings > Provider connections or with `usine login claude`.";
        const asked: Array<string> = [];
        const sandbox: SupervisorPlacementService = {
          ...available,
          brainUnavailable: (configured) =>
            Effect.sync(() => {
              asked.push(configured.harness);
              return Option.some(SupervisorUnavailable.make({ message: fix }));
            }),
        };
        const { layer } = yield* conversations(store, { scripts: [], sandbox });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const status = yield* service.status;
          assert.deepStrictEqual(status, SupervisorSetupRequired.make({ reason: fix }));
          assert.isNotEmpty(asked);
          assert.isTrue(asked.every((harness) => harness === brain.harness));
          const refused = yield* service.start(request("Hello"), as(ada)).pipe(Effect.flip);
          assert.strictEqual(refused._tag, "SupervisorNotReady");
        }).pipe(asOperator, Effect.provide(layer));
        // The sandbox's own reason comes first, and the credential check doesn't run then.
        const checks = asked.length;
        const runtime = SupervisorUnavailable.make({ message: "Podman or Docker isn't installed" });
        const both = yield* conversations(store, {
          scripts: [],
          sandbox: { ...sandbox, unavailable: Effect.succeedSome(runtime) },
        });
        yield* Effect.gen(function* () {
          const status = yield* (yield* Conversations).status;
          assert.deepStrictEqual(
            status,
            SupervisorSetupRequired.make({ reason: "Podman or Docker isn't installed" }),
          );
          assert.strictEqual(asked.length, checks);
        }).pipe(asOperator, Effect.provide(both.layer));
      }).pipe(Effect.scoped),
  );

  for (const outcome of ["passed", "failed"] as const)
    it.live(`publishes the status to readers once the startup check has ${outcome}`, () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const ended = yield* Deferred.make<Option.Option<SupervisorUnavailable>>();
        const failure = SupervisorUnavailable.make({
          message: "The supervisor's startup check failed: the sandbox can't reach the model relay",
        });
        const published: Array<ScopedChange> = [];
        const { layer } = yield* conversations(store, {
          scripts: [],
          published,
          sandbox: { ...available, checked: Deferred.await(ended) },
        });
        yield* Effect.gen(function* () {
          yield* Conversations;
          const configuration = () =>
            published.filter(({ target }) => target.kind === "configuration");
          yield* Effect.sleep("20 millis");
          assert.deepStrictEqual(configuration(), [], "no notice before the check ends");
          yield* Deferred.succeed(
            ended,
            outcome === "passed" ? Option.none() : Option.some(failure),
          );
          yield* Effect.sync(configuration).pipe(
            Effect.filterOrFail((notices) => notices.length > 0),
            Effect.retry(Schedule.spaced("5 millis")),
            Effect.timeout("5 seconds"),
            Effect.orDie,
          );
          assert.deepStrictEqual(configuration(), [
            { audience: { _tag: "Readers" }, target: { kind: "configuration", id: "instance" } },
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
    );
});

describe("the supervisor on an instance with a local worker", () => {
  it.live(
    "is ready with the harness's own login and no container runtime, answers an instance admin's turn on this host, and refuses every other member with the reason",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-local-" });
        // The instance's workers default to one local worker.
        const loaded = yield* instance({ supervisor: brain });
        assert.deepStrictEqual(
          loaded.config.workers.map(({ kind }) => kind),
          ["local"],
        );
        const checked: Array<ProbeTarget> = [];
        // Claude Code is signed in with its own login, so its preflight passes.
        const signedIn: HarnessRuntime = {
          id: brain.harness,
          open: () => Effect.die("The placement opens no session"),
          complete: () => Effect.die("The placement runs no completion"),
          stop: () => Effect.die("The placement stops no session"),
          preflight: (checkedBrain, target) =>
            Effect.sync(() => {
              checked.push(target);
              return HarnessReady.make({ harness: checkedBrain.harness });
            }),
        };
        // No container runtime runs: any command fails the test.
        const noCommands = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
          ChildProcessSpawner.make(() => Effect.die("The host placement runs no command")),
        );
        const placementContext = yield* Layer.build(
          supervisorPlacementLayer(
            InstanceDirectory.make(directory),
            InstanceId.make("00000000-0000-4000-8000-000000000001"),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Harnesses.layerFrom(
                  HarnessCatalog.make({
                    descriptors: catalog.descriptors.filter(({ id }) => id === brain.harness),
                  }),
                  [signedIn],
                ),
                fixedInstanceLayer(loaded),
                noCommands,
                NodeFileSystem.layer,
                NodeCrypto.layer,
              ),
            ),
          ),
        );
        const hostPlacement = Context.get(placementContext, SupervisorPlacement);
        const store = yield* memoryStore;
        yield* fs.makeDirectory(`${directory}/sources/acme/app`, { recursive: true });
        yield* fs.writeFileString(`${directory}/sources/acme/app/README.md`, "# acme/app\n");
        const { layer, observed, grants } = yield* conversations(store, {
          scripts: [script("Nothing waits for you.")],
          sandbox: hostPlacement,
          sources: `${directory}/sources`,
        });
        const admin = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];
        const asAdmin = Effect.provideService(RequestPermissions, admin);
        yield* Ref.set(grants, admin);
        const answered = yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const status = yield* service.status;
          assert.strictEqual(status._tag, "SupervisorReady");
          const [target] = checked;
          assert(target !== undefined, "the status ran the preflight of local attempts");
          assert.strictEqual(target.host._tag, "LocalProcess");
          assert.strictEqual(target.credential, "host-login");
          const facts = yield* service.placement;
          assert.deepStrictEqual(facts, { kind: "host", tools: "all", refusal: Option.none() });
          const started = yield* service.start(request("What needs me?"), as(ada));
          const done = yield* until(started.conversation.id, (turns) =>
            turns.every(({ state }) => state._tag === "Succeeded"),
          );
          assert.deepStrictEqual<ReadonlyArray<unknown>>(
            done.messages.flatMap(({ role, body }) => (role === "supervisor" ? [body] : [])),
            ["Nothing waits for you."],
          );
          const seat = observed[0]?.seat;
          assert(seat !== undefined);
          assert.strictEqual(seat.host._tag, "LocalProcess");
          assert.strictEqual(seat.credential, "host-login");
          assert.strictEqual(seat.worker, WorkerName.make("local"));
          assert.strictEqual(seat.tools, "all", "an instance admin's turn has the harness's tools");
          return done;
        }).pipe(asAdmin, Effect.provide(layer));
        // A project operator, who isn't an instance admin, can't ask the supervisor on the host.
        yield* Ref.set(grants, operator);
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const reason =
            "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.";
          const facts = yield* service.placement;
          assert.deepStrictEqual(facts, {
            kind: "host",
            tools: "all",
            refusal: Option.some(reason),
          });
          const refusedStart = yield* service
            .start(request("And me?"), as(grace))
            .pipe(Effect.flip);
          assert.strictEqual(refusedStart._tag, "SupervisorNotReady");
          assert.strictEqual(refusedStart.message, reason);
          const id = answered.conversation.id;
          const refusedUpload = yield* service.upload(id, logFile).pipe(Effect.flip);
          assert.strictEqual(refusedUpload._tag, "SupervisorNotReady");
          assert.strictEqual(refusedUpload.message, reason);
          const refusedPost = yield* service
            .post(id, message("And now?"), as(grace))
            .pipe(Effect.flip);
          assert.strictEqual(refusedPost._tag, "SupervisorNotReady");
          assert.strictEqual(refusedPost.message, reason);
          const after = yield* service.read(id);
          assert.deepStrictEqual(states(after.turns), ["Succeeded"], "no turn was queued");
          const listed = yield* service.list(Option.none(), Option.none());
          assert.lengthOf(listed, 1, "no conversation was stored");
          assert.lengthOf(observed, 1, "no seat was opened");
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    30_000,
  );
});

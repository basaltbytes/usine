// @module-tag timing
import { NodeCrypto, NodeFileSystem, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import type { HarnessRuntime, ProbeTarget } from "@usine/agents/harness/node";
import {
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import {
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { HarnessReady } from "@usine/core/agent/capability";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import type { ScopedChange } from "@usine/core/changes";
import {
  PostedWithSession,
  MessageBody,
  isAttachedMessage,
  MessageSequence,
  type Turn,
  TurnSource,
} from "@usine/core/conversation";
import { EnginePersistenceError } from "@usine/engine/engine";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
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
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { Conversations, SupervisorSetupRequired } from "../../src/conversation/conversations.ts";
import { TestClock } from "effect/testing";
import { SupervisorEvents } from "../../src/conversation/events/events.ts";
import {
  conversationInstance,
  failureMatch,
  history,
  saveRules,
  sqliteStores,
  withRules,
} from "./events/fixture.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { Permissions } from "../../src/conversation/permissions/permissions.ts";
import { supervisorPlacementLayer } from "../../src/supervisor-placement.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { available, brain, queueLog, seat, script } from "./harness.ts";
import {
  ada,
  as,
  conversations,
  eventsStored,
  grace,
  until,
  head,
  memoryStore,
  message,
  operator,
  project,
  request,
  type Setup,
} from "./fixture.ts";

const viewer = [PermissionGrant.make({ permission: "read", scope: project })];
const logFile = { name: "logs.txt", mediaType: "text/plain", data: new Uint8Array([97]) };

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
            data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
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
          const denied = yield* service.upload(id, logFile, ada.id).pipe(viewerOnly, Effect.flip);
          assert.strictEqual(denied._tag, "AccessDenied");
          const hidden = yield* service
            .attachment(id, file.reference.id)
            .pipe(Effect.provideService(RequestPermissions, []), Effect.flip);
          assert.strictEqual(hidden._tag, "ConversationNotFound");
          const ref = yield* service.upload(id, { ...logFile, mediaType: "image/png" }, ada.id);
          assert.strictEqual(ref.mediaType, "application/octet-stream");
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

  it.effect("retries pending matches after setup and saver access recover", () =>
    Effect.gen(function* () {
      const outage = EnginePersistenceError.make({ operation: "read access", cause: "offline" });
      let offline = false;
      const services = SupervisorEvents.layer(() =>
        offline ? Effect.fail(outage) : Effect.succeed(operator),
      ).pipe(Layer.provideMerge(Layer.mergeAll(history, sqliteStores, memoryPermissionStoreLayer)));
      const stores = yield* Layer.build(services);
      const events = Context.get(stores, SupervisorEvents);
      const { entries, logger } = queueLog();
      const notices: Array<ScopedChange> = [];
      const setup = yield* conversations(Layer.succeedContext(stores), {
        scripts: [script("Investigated")],
        published: notices,
      });
      const rule = { name: "failures", instruction: "Explain this failure." };
      const ready = yield* Ref.get(setup.current);
      const initial = yield* withRules(ready, [{ ...rule, paused: true }]);
      const enabled = yield* withRules(ready, [{ ...rule, paused: false }]);
      yield* saveRules(initial, as(ada)).pipe(Effect.provideContext(stores));
      yield* saveRules(enabled, as(ada)).pipe(Effect.provideContext(stores));
      const [active] = yield* events.active(enabled.config);
      assert(active !== undefined);
      const unset = yield* conversationInstance({});
      const unavailable = yield* withRules(unset, [{ ...rule, paused: false }]);
      yield* Ref.set(setup.current, unavailable);
      yield* events.journal.record("failure", failureMatch(active));
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* TestClock.adjust("2 seconds");
        const before = yield* service.list(Option.none(), Option.none());
        assert.isEmpty(before);
        const waiting = yield* events.journal.pending;
        assert.isTrue(waiting);
        offline = true;
        yield* Ref.set(setup.current, enabled);
        yield* TestClock.adjust("2 seconds");
        const pending = yield* events.journal.pending;
        assert.isTrue(pending);
        offline = false;
        yield* TestClock.adjust("2 seconds");
        const [summary] = yield* service.list(Option.none(), Option.some(ada.id));
        assert(summary !== undefined);
        const record = yield* service.read(summary.conversation.id);
        assert.deepStrictEqual(states(record.turns), ["Succeeded"]);
        assert.include(setup.observed[0]?.message ?? "", rule.instruction);
        assert.include(entries[0], {
          member: ada.login,
          source: "rule",
          rule: rule.name,
          queuedBehind: 0,
        });
        assert.isTrue(
          notices.some(
            ({ target }) => target.kind === "conversation" && target.id === summary.conversation.id,
          ),
        );
      }).pipe(
        asOperator,
        Effect.provide(setup.layer),
        Effect.provideContext(stores),
        Effect.withLogger(logger),
      );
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
        const edited = yield* conversationInstance({ supervisor: brain, supervisor_persona: next });
        yield* Ref.set(current, edited);
        yield* service.post(conversation.id, message("And now?"), as(ada));
        yield* until(conversation.id, (turns) => turns[1]?.state._tag === "Succeeded");
        const other = yield* service.start(request("What needs me?"), as(grace));
        yield* until(other.conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const cleared = yield* conversationInstance({ supervisor: brain });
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
      const { entries, logger } = queueLog();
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
        assert.include(entries[0], { member: ada.login, source: "member", queuedBehind: 0 });
        assert.include(entries[1], { member: grace.login, source: "member", queuedBehind: 1 });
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
      }).pipe(asOperator, Effect.provide(layer), Effect.withLogger(logger));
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

  it.live("runs a turn that a restart cut again in its conversation, before the queued one", () =>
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
      const release = yield* Deferred.make<void>();
      const after = yield* conversations(store, {
        scripts: [script("answered after restart"), script("answered next")],
        released: Deferred.await(release),
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* service.post(id, message("Posted while held"), as(ada));
        const held = yield* service.read(id);
        assert.deepStrictEqual(states(held.turns), ["Running", "Queued", "Queued"]);
        assert.isEmpty(after.starts, "no session opens before the release");
        yield* Deferred.succeed(release, undefined);
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
          done.messages.map(({ role, body }) => [role, body]),
          [
            ["member", "Long question"],
            ["member", "Queued question"],
            ["member", "Posted while held"],
            ["supervisor", "answered after restart"],
            ["supervisor", "answered next"],
          ],
        );
      }).pipe(asOperator, Effect.provide(after.layer));
      const [again, next] = after.observed;
      assert.include(again?.message, "usine restarted while you worked on the message below");
      assert.include(again?.message, "Long question");
      assert.notInclude(next?.message, "usine restarted");
    }).pipe(Effect.scoped),
  );

  it.live("runs an approved call once, though the turn makes it again after a restart", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const call = OperationCall.make({
        operation: OperationName.make("retry"),
        summary: "Retry a failed run",
        arguments: { runId: "run-1" },
        target: CallTarget.make("run run-1"),
        scope: project,
        permission: "operate",
      });
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, { scripts: [script("lost", Option.some(never))] });
      yield* Ref.set(before.calls, [call]);
      const first = yield* Scope.make();
      const running = yield* Layer.buildWithScope(before.layer, first);
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const started = yield* service.start(request("Retry run 1"), as(ada));
        const conversation = started.conversation.id;
        yield* eventsStored(conversation, 3);
        const [waiting] = yield* permissions.ofConversation(conversation, Option.none());
        if (waiting === undefined) return assert.fail("The turn stored no request");
        yield* service.answer(conversation, waiting.request.id, "once", as(grace));
        return conversation;
      }).pipe(asOperator, Effect.provideContext(running));
      yield* Scope.close(first, Exit.void);
      assert.deepStrictEqual(before.ran, [call]);

      const after = yield* conversations(store, {
        scripts: [script("the run is retrying"), script("reported")],
      });
      yield* Ref.set(after.calls, [call]);
      yield* Effect.gen(function* () {
        const permissions = yield* Permissions;
        yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        const requests = yield* permissions.ofConversation(id, Option.none());
        assert.deepStrictEqual(
          requests.map(({ request }) => request.state._tag),
          ["Ran"],
          "the call made again returns the first request",
        );
      }).pipe(asOperator, Effect.provide(after.layer));
      assert.isEmpty(after.ran);
      assert.include(after.observed[0]?.message, '"outcome":"ran"');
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
    "lets a viewer read a project conversation, mark it read and archive it, and refuses the viewer's post",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const never = yield* Deferred.make<void>();
        const published: Array<ScopedChange> = [];
        const { layer } = yield* conversations(store, {
          scripts: [script("never", Option.some(never))],
          published,
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const started = yield* service.start(request("Hello"), as(ada)).pipe(asOperator);
          const id = started.conversation.id;
          // The turn then waits for its answer, so it publishes no further notice.
          yield* eventsStored(id, 3).pipe(asOperator);
          const asViewer = Effect.provideService(RequestPermissions, viewer);
          const read = yield* service.read(id).pipe(asViewer);
          assert.strictEqual(read.conversation.id, id);
          const outsider = Effect.provideService(RequestPermissions, [
            PermissionGrant.make({
              permission: "read",
              scope: ProjectScope.make({ project: ProjectId.make("other") }),
            }),
          ]);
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
          const notices = published.length;
          assert.isAbove(notices, 0);
          yield* service.archive(id, grace.id).pipe(asViewer);
          for (const refusal of [
            service.markRead(id, MessageSequence.make(1), grace.id),
            service.archive(id, grace.id),
            service.unarchive(id, grace.id),
          ]) {
            const failure = yield* refusal.pipe(outsider, Effect.flip);
            assert.strictEqual(failure._tag, "ConversationNotFound");
          }
          const archived = yield* list;
          assert.deepStrictEqual(archived[0]?.archived, Option.some(true));
          yield* service.unarchive(id, grace.id).pipe(asViewer);
          const returned = yield* list;
          assert.deepStrictEqual(returned[0]?.archived, Option.some(false));
          assert.lengthOf(published, notices, "a member's own archive notifies no one");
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
          assert.strictEqual(done.turns[1]?.restarted, "replayed");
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
        changes: missing.pipe(Option.some, Stream.succeed),
        checked: Effect.succeedSome(missing),
        recheck: Effect.succeedSome(missing),
        brainUnavailable: () => Effect.die("A sandbox that can't run checks no credential"),
        open: () => Effect.die("The test opens no sandbox"),
        run: () => Effect.die("The test opens no sandbox"),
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
          const upload = yield* service.upload(id, logFile, ada.id).pipe(Effect.flip);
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
});

describe("the supervisor on an instance with a local worker", () => {
  it.live(
    "is ready with the harness's own login and no container runtime, answers an instance admin's turn on this host, and refuses every other member with the reason",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-local-" });
        // The instance's workers default to one local worker.
        const loaded = yield* conversationInstance({ supervisor: brain });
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
          const refusedUpload = yield* service.upload(id, logFile, ada.id).pipe(Effect.flip);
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

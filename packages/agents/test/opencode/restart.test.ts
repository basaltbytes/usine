// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import {
  type AgentSessionEvent,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
import { OperatorMessage, Steer } from "@usine/core/attempt/channel";
import { Clock, Deferred, Effect, Fiber, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { RemoteShell } from "../../src/child-host/child-host.ts";
import { ChildProcessLost } from "../../src/child-host/loss.ts";
import { CONTINUATION_MESSAGE } from "../../src/harness/continuation.ts";
import { serverRestartTurn } from "../../src/harness/user-turn.ts";
import { openCodeMessageId } from "../../src/harness/opencode/codec.ts";
import { OpenCodeServer } from "../../src/harness/opencode/server.ts";
import { ChildBackend, ChildRequest, SessionOperationError } from "../../src/runtime.ts";
import {
  assertPrompt,
  childRequest,
  event,
  execution,
  firstExecutionEnds,
  forkedCheck,
  goesOn,
  launched,
  repliedOnly,
  type ScriptedBridge,
  scriptedBackend,
  scriptedServer,
  scriptedServerWith,
  SESSION,
  tokens,
} from "./scripted-bridge.ts";

const remoteRequest = ChildRequest.make({
  ...childRequest,
  host: RemoteShell.make({
    ssh: { command: "ssh", args: [] },
    sshEnvironment: {},
    destination: "scripted.worker",
  }),
});

const lost = SessionOperationError.make({
  operation: "stream",
  sessionId: Option.some(childRequest.session.id),
  message: "The OpenCode bridge exited with code 137: killed",
  cause: ChildProcessLost.make({ exitCode: 137, stderrTail: "killed" }),
});

/** The lines that end the first execution while a background shell runs. */
const answeredWithBackground = [
  {
    event: {
      type: "shell.created",
      data: {
        info: { id: "sh_1", command: "pnpm test", metadata: { sessionID: SESSION } },
      },
    },
  },
  event("session.tool.success", { id: "call_1", content: [{ type: "text", text: "done" }] }),
  event("session.text.ended", { text: "FIRST" }),
  event("session.step.ended"),
  event("session.usage.updated", { cost: 0.01, tokens: tokens(100, 10) }),
  event("session.execution.succeeded"),
];

/** A remote request that resumes the scripted session with `guidance` restored as unread. */
const resumed = (guidance: Steer) =>
  ChildRequest.make({
    ...remoteRequest,
    resume: Option.some(
      HarnessSession.make({
        id: HarnessSessionId.make(SESSION),
        cwd: remoteRequest.cwd,
        home: Option.some("/work/opencode"),
      }),
    ),
    unread: [{ id: guidance.id, message: guidance.message }],
  });

/** Launches `resumed(guidance)` over `server` in a scoped fiber. */
const launchResumed = (server: Layer.Layer<OpenCodeServer>, guidance: Steer) =>
  Effect.gen(function* () {
    const backend = yield* ChildBackend;
    return yield* backend.launch(resumed(guidance));
  }).pipe(Effect.provide(scriptedBackend(server)), Effect.forkScoped);

/** Answers the runtime's lookup of the restored steer with `status`, and returns its input ID. */
const restoredLookup = (bridge: ScriptedBridge, status: number) =>
  Effect.gen(function* () {
    const lookup = yield* bridge.request;
    assert.strictEqual(lookup.method, "GET");
    const prefix = `/api/session/${SESSION}/message/`;
    assert(lookup.path.startsWith(prefix), `${lookup.path} looks up a message`);
    const inputId = lookup.path.slice(prefix.length);
    yield* bridge.reply(
      lookup,
      status,
      status === 200 ? { data: { id: inputId, type: "user" } } : { message: "Message not found" },
    );
    return inputId;
  });

/** Asserts that the session reported reading `guidance` once. */
const assertReadOnce = (seen: ReadonlyArray<AgentSessionEvent>, guidance: Steer) =>
  assert.strictEqual(
    seen.filter((value) => value._tag === "OperatorMessageRead" && value.messageId === guidance.id)
      .length,
    1,
  );

describe("OpenCode restart", () => {
  for (const delivery of ["delivered", "pending", "lookup failed"] as const)
    it.live(`reconciles an unread steer after a remote restart: ${delivery}`, () =>
      Effect.gen(function* () {
        const { server, bridge, running, seen, ended } = yield* launched("OLD", remoteRequest);
        const guidance = Steer.make({ message: "Reply STEERED instead." });
        const deliveries: Array<boolean> = [];
        const steering = yield* Effect.forkScoped(
          running.intervene(guidance, (receipt) =>
            Effect.sync(() => deliveries.push(Option.isSome(receipt))),
          ),
        );
        const posted = yield* bridge.request;
        const id = assertPrompt(posted, guidance.message);
        assert(Option.isSome(id));
        yield* bridge.reply(posted, 200, { data: { id: id.value } });
        yield* Fiber.join(steering);
        // The bridge loses the delivery event, so the conversation still considers it unread.
        yield* server.bridges;
        yield* bridge.lose(lost);
        const reopened = yield* server.bridges;
        const continued = yield* reopened.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
        const resent = yield* reopened.request;
        assert.deepStrictEqual(assertPrompt(resent, guidance.message), id);
        yield* reopened.reply(resent, 200, { data: { id: id.value } });
        const lookup = yield* reopened.request;
        assert.strictEqual(lookup.method, "GET");
        assert.strictEqual(lookup.path, `/api/session/${SESSION}/message/${id.value}`);
        yield* reopened.reply(
          lookup,
          delivery === "delivered" ? 200 : delivery === "pending" ? 404 : 500,
          delivery === "delivered"
            ? { data: { id: id.value, type: "user", text: guidance.message } }
            : { message: "Message unavailable" },
        );
        if (delivery === "lookup failed") {
          const error = yield* running.result.pipe(Effect.flip);
          assert.strictEqual(error._tag, "SessionOperationError");
          assert.include(error.message, "status 500");
          assert.deepStrictEqual(deliveries, []);
          return;
        }
        for (const line of execution("msg_continue", "CONTINUED")) yield* reopened.emit(line);
        if (delivery === "pending") {
          const early = yield* running.result.pipe(Effect.timeoutOption("200 millis"));
          assert(Option.isNone(early), "undelivered guidance still requires its execution");
          assert.deepStrictEqual(deliveries, []);
          for (const line of execution(id.value, "STEERED")) yield* reopened.emit(line);
        }
        yield* goesOn(reopened);
        const result = yield* running.result;
        yield* ended;
        assert.strictEqual(result.message, "TASK DONE");
        assert.deepStrictEqual(deliveries, [true]);
        assert.strictEqual(
          seen.filter(
            (value) => value._tag === "OperatorMessageRead" && value.messageId === guidance.id,
          ).length,
          1,
        );
      }).pipe(Effect.scoped),
    );

  it.live("acknowledges a delivered steer restored from the journal on resume", () =>
    Effect.gen(function* () {
      const guidance = Steer.make({ message: "Reply STEERED instead." });
      const server = yield* scriptedServer;
      const launching = yield* launchResumed(server.layer, guidance);
      const bridge = yield* server.bridge;
      assert.strictEqual(bridge.target.transport, "resume");
      const continued = yield* bridge.request;
      assertPrompt(continued, `${serverRestartTurn(bridge.target.host)}\n${CONTINUATION_MESSAGE}`);
      yield* bridge.reply(continued, 200, { data: { id: "msg_continue" } });
      const resent = yield* bridge.request;
      const id = assertPrompt(resent, guidance.message);
      assert(Option.isSome(id));
      yield* bridge.reply(resent, 200, { data: { id: id.value } });
      const lookup = yield* bridge.request;
      assert.strictEqual(lookup.path, `/api/session/${SESSION}/message/${id.value}`);
      yield* bridge.reply(lookup, 200, { data: { id: id.value, type: "user" } });
      const running = yield* Fiber.join(launching);
      for (const line of execution("msg_continue", "RESUMED")) yield* bridge.emit(line);
      yield* goesOn(bridge);
      const result = yield* running.result;
      assert.strictEqual(result.message, "TASK DONE");
      const seen = yield* Stream.runCollect(running.events);
      assertReadOnce(seen, guidance);
    }).pipe(Effect.scoped),
  );

  for (const status of ["delivered", "lost"] as const)
    it.live(`reconciles a restored steer with an idle retained bridge: ${status}`, () =>
      Effect.gen(function* () {
        const guidance = Steer.make({ message: "Reply STEERED instead." });
        const server = yield* scriptedServerWith({ retained: true });
        const launching = yield* launchResumed(server.layer, guidance);
        const bridge = yield* server.bridge;
        const inputId = yield* restoredLookup(bridge, status === "delivered" ? 200 : 404);
        const continued = yield* bridge.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* bridge.reply(continued, 200, { data: { id: "msg_continue" } });
        if (status === "lost") {
          const resent = yield* bridge.request;
          assert.deepStrictEqual(assertPrompt(resent, guidance.message), Option.some(inputId));
          yield* bridge.reply(resent, 200, { data: { id: inputId } });
          const again = yield* bridge.request;
          assert.strictEqual(again.path, `/api/session/${SESSION}/message/${inputId}`);
          yield* bridge.reply(again, 404, { message: "Message not found" });
        }
        const running = yield* Fiber.join(launching);
        for (const line of execution("msg_continue", "RESUMED")) yield* bridge.emit(line);
        if (status === "lost") {
          const early = yield* running.result.pipe(Effect.timeoutOption("200 millis"));
          assert(Option.isNone(early), "the resent steer still requires its execution");
          for (const line of execution(inputId, "STEERED")) yield* bridge.emit(line);
        }
        if (status === "lost") yield* goesOn(bridge);
        const result = yield* running.result;
        assert.strictEqual(result.message, status === "delivered" ? "RESUMED" : "TASK DONE");
        const seen = yield* Stream.runCollect(running.events);
        assertReadOnce(seen, guidance);
      }).pipe(Effect.scoped),
    );

  for (const status of ["delivered", "queued", "lost"] as const)
    it.live(`reconciles a restored steer with a running retained bridge: ${status}`, () =>
      Effect.gen(function* () {
        const guidance = Steer.make({ message: "Reply STEERED instead." });
        const inputId = openCodeMessageId(childRequest.session.id, guidance.id);
        const server = yield* scriptedServerWith({
          retained: true,
          active: [SESSION],
          inbox: status === "queued" ? [{ id: inputId }] : [],
        });
        const launching = yield* launchResumed(server.layer, guidance);
        const bridge = yield* server.bridge;
        if (status !== "queued") {
          const looked = yield* restoredLookup(bridge, status === "delivered" ? 200 : 404);
          assert.strictEqual(looked, inputId);
        }
        if (status === "lost") {
          const resent = yield* bridge.request;
          assert.deepStrictEqual(assertPrompt(resent, guidance.message), Option.some(inputId));
          yield* bridge.reply(resent, 200, { data: { id: inputId } });
        }
        const running = yield* Fiber.join(launching);
        yield* bridge.setActive([]);
        yield* bridge.setInbox([]);
        for (const line of [
          ...(status === "delivered"
            ? []
            : [event("session.inbox.delivered", { inboxID: inputId })]),
          event("session.text.ended", { text: "STEERED" }),
          event("session.step.ended"),
          event("session.execution.succeeded"),
        ])
          yield* bridge.emit(line);
        yield* goesOn(bridge);
        const result = yield* running.result;
        assert.strictEqual(result.message, "TASK DONE");
        const seen = yield* Stream.runCollect(running.events);
        assertReadOnce(seen, guidance);
      }).pipe(Effect.scoped),
    );

  it.live(
    "resends a lost steer before the operator's next message to a paused running bridge",
    () =>
      Effect.gen(function* () {
        const guidance = Steer.make({ message: "Reply STEERED instead." });
        const inputId = openCodeMessageId(childRequest.session.id, guidance.id);
        const server = yield* scriptedServerWith({ retained: true, active: [SESSION] });
        const launching = yield* Effect.gen(function* () {
          const backend = yield* ChildBackend;
          return yield* backend.launch(ChildRequest.make({ ...resumed(guidance), paused: true }));
        }).pipe(Effect.provide(scriptedBackend(server.layer)), Effect.forkScoped);
        const bridge = yield* server.bridge;
        const looked = yield* restoredLookup(bridge, 404);
        assert.strictEqual(looked, inputId);
        const running = yield* Fiber.join(launching);
        const early = yield* bridge.request.pipe(Effect.timeoutOption("200 millis"));
        assert(Option.isNone(early), "the paused session doesn't resend the steer at once");
        const next = Steer.make({ message: "Then reply NEXT." });
        const steering = yield* Effect.forkScoped(running.intervene(next, () => Effect.void));
        const resent = yield* bridge.request;
        assert.deepStrictEqual(assertPrompt(resent, guidance.message), Option.some(inputId));
        yield* bridge.reply(resent, 200, { data: { id: inputId } });
        const posted = yield* bridge.request;
        const nextId = assertPrompt(posted, next.message);
        assert(Option.isSome(nextId));
        yield* bridge.reply(posted, 200, { data: { id: nextId.value } });
        yield* Fiber.join(steering);
      }).pipe(Effect.scoped),
  );

  it.live("checks no background work after a restart until an execution succeeds", () =>
    Effect.gen(function* () {
      const { server, bridge, running, until } = yield* launched("OLD", remoteRequest);
      for (const line of answeredWithBackground) yield* bridge.emit(line);
      yield* until("BackgroundWorkUpdated");
      const first = yield* server.bridges;
      assert.strictEqual(first, bridge);
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      // The earlier process's shell stopped with it, so the answer no longer waits for it.
      yield* reopened.emit({
        event: { type: "shell.exited", data: { id: "sh_1", exit: 0, status: "exited" } },
      });
      yield* Effect.sleep("200 millis");
      const answered = yield* reopened.answered;
      assert(
        !answered.some(({ path }) => path.startsWith("/api/experimental/job")),
        "the end of the earlier process's work checks nothing",
      );
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
    }).pipe(Effect.scoped),
  );

  it.live("reopens the saved session on a new remote bridge and continues it", () =>
    Effect.gen(function* () {
      const { server, bridge, running, until, seen } = yield* launched("OLD", remoteRequest);
      for (const line of answeredWithBackground) yield* bridge.emit(line);
      const waiting = yield* until("BackgroundWorkUpdated");
      assert(waiting._tag === "BackgroundWorkUpdated");
      assert(Option.isSome(waiting.work));
      const first = yield* server.bridges;
      assert.strictEqual(first, bridge);
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      assert.strictEqual(reopened.target.transport, "replace");
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      const environments = yield* reopened.environments;
      assert.deepStrictEqual(environments, [SESSION]);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
      const background = seen.flatMap((value) =>
        value._tag === "BackgroundWorkUpdated" ? [value.work] : [],
      );
      assert(
        background.some(Option.isNone),
        "the restart reports the earlier process's background work as unknown",
      );
    }).pipe(Effect.scoped),
  );

  it.live("sends the task to a reopened session whose history holds no input", () =>
    Effect.gen(function* () {
      const server = yield* scriptedServerWith({ messages: [] });
      const launching = yield* Effect.gen(function* () {
        const backend = yield* ChildBackend;
        return yield* backend.launch(remoteRequest);
      }).pipe(Effect.provide(scriptedBackend(server.layer)), Effect.forkScoped);
      const bridge = yield* server.bridges;
      const prompt = yield* bridge.request;
      assertPrompt(prompt, remoteRequest.prompt);
      yield* bridge.reply(prompt, 200, { data: { id: "msg_prompt" } });
      const running = yield* Fiber.join(launching);
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const task = yield* reopened.request;
      assertPrompt(task, remoteRequest.prompt);
      yield* reopened.reply(task, 200, { data: { id: "msg_task" } });
      for (const line of execution("msg_task", "DONE")) yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "DONE");
    }).pipe(Effect.scoped),
  );

  it.live("continues a reopened session whose inbox still holds the task", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest, {
        messages: [],
        inbox: [{ id: "msg_prompt" }],
      });
      yield* server.bridges;
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.setInbox([]);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of execution("msg_continue", "AFTER")) yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
    }).pipe(Effect.scoped),
  );

  it.live("continues a reopened session that delivers the task while recovery reads it", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest, {
        messages: [],
        inbox: [{ id: "msg_prompt" }],
        hold: (index) => (index === 1 ? ["inbox"] : []),
      });
      yield* server.bridges;
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const inbox = yield* reopened.request;
      assert.strictEqual(inbox.path, `/api/session/${SESSION}/inbox`);
      yield* reopened.setMessages([{ id: "msg_prompt", type: "user" }]);
      yield* reopened.setInbox([]);
      yield* reopened.reply(inbox, 200, { data: [] });
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of execution("msg_continue", "AFTER")) yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
    }).pipe(Effect.scoped),
  );

  it.live("sends the task to a saved session that holds no input when it resumes", () =>
    Effect.gen(function* () {
      const server = yield* scriptedServerWith({ messages: [] });
      const request = ChildRequest.make({
        ...remoteRequest,
        resume: Option.some(
          HarnessSession.make({
            id: HarnessSessionId.make(SESSION),
            cwd: remoteRequest.cwd,
            home: Option.some("/work/opencode"),
          }),
        ),
      });
      const launching = yield* Effect.gen(function* () {
        const backend = yield* ChildBackend;
        return yield* backend.launch(request);
      }).pipe(Effect.provide(scriptedBackend(server.layer)), Effect.forkScoped);
      const bridge = yield* server.bridge;
      const task = yield* bridge.request;
      assertPrompt(task, request.prompt);
      yield* bridge.reply(task, 200, { data: { id: "msg_task" } });
      const running = yield* Fiber.join(launching);
      for (const line of execution("msg_task", "DONE")) yield* bridge.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "DONE");
    }).pipe(Effect.scoped),
  );

  it.live("reopens again when the bridge is lost during the continuation post of a reopen", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest);
      yield* server.bridges;
      yield* bridge.lose(lost);
      const second = yield* server.bridges;
      const posted = yield* second.request;
      assertPrompt(posted, CONTINUATION_MESSAGE);
      yield* second.lose(lost);
      const third = yield* server.bridges.pipe(Effect.timeoutOption("1 second"));
      const failure = yield* running.result.pipe(Effect.flip, Effect.timeoutOption("100 millis"));
      assert(
        Option.isSome(third),
        `the session doesn't reopen a second time: ${Option.getOrUndefined(Option.map(failure, (error) => error.message))}`,
      );
      assert.strictEqual(third.value.target.transport, "replace");
      const continued = yield* third.value.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* third.value.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* third.value.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
    }).pipe(Effect.scoped),
  );

  // Catches a session that fails, or that sends the input twice, when its bridge dies mid-post.
  it.live("reopens once when the bridge is lost while it posts the input after a reply", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest);
      yield* server.bridges;
      yield* repliedOnly(bridge, running);
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of execution("msg_continue", "AFTER")) yield* reopened.emit(line);
      assert.strictEqual((yield* running.result).message, "AFTER");
      const third = yield* server.bridges.pipe(Effect.timeoutOption("200 millis"));
      assert(Option.isNone(third), "the session reopens once");
    }).pipe(Effect.scoped),
  );

  it.live("fails the session with the loss when three reopens in a row lose their bridge", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest);
      yield* server.bridges;
      yield* bridge.lose(lost);
      for (let reopen = 0; reopen < 3; reopen++) {
        const reopened = yield* server.bridges;
        const continued = yield* reopened.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* reopened.lose(lost);
      }
      const error = yield* running.result.pipe(Effect.flip);
      assert.strictEqual(error._tag, "SessionOperationError");
      assert.strictEqual(error.message, lost.message);
      const fourth = yield* server.bridges.pipe(Effect.timeoutOption("200 millis"));
      assert(Option.isNone(fourth), "the session doesn't reopen a fourth time");
    }).pipe(Effect.scoped),
  );

  it.live(
    "sends no operator message while it fails a session whose recovery failed, and reports it unread when the session's scope closes",
    () =>
      Effect.gen(function* () {
        const message = OperatorMessage.make({ message: "Reply LATE instead." });
        const deliveries: Array<boolean> = [];
        yield* Effect.gen(function* () {
          const server = yield* scriptedServer;
          const closing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // The reopened bridge's close waits, which holds OpenCode's `fail` before it fails the
          // session.
          const held = Layer.effect(
            OpenCodeServer,
            Effect.map(OpenCodeServer, (inner) =>
              OpenCodeServer.of({
                ...inner,
                open: (target) =>
                  Effect.map(inner.open(target), (connection) =>
                    target.transport === "replace"
                      ? {
                          ...connection,
                          close: Deferred.succeed(closing, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                            Effect.andThen(connection.close),
                          ),
                        }
                      : connection,
                  ),
              }),
            ),
          ).pipe(Layer.provide(server.layer));
          const launching = yield* Effect.gen(function* () {
            const backend = yield* ChildBackend;
            return yield* backend.launch(remoteRequest);
          }).pipe(Effect.provide(scriptedBackend(held)), Effect.forkScoped);
          const bridge = yield* server.bridges;
          const prompt = yield* bridge.request;
          assertPrompt(prompt, remoteRequest.prompt);
          yield* bridge.reply(prompt, 200, { data: { id: "msg_prompt" } });
          const running = yield* Fiber.join(launching);
          yield* bridge.lose(lost);
          const reopened = yield* server.bridges;
          const continued = yield* reopened.request;
          assertPrompt(continued, CONTINUATION_MESSAGE);
          yield* reopened.reply(continued, 500, { message: "The session can't take input" });
          yield* Deferred.await(closing);
          const intervening = yield* Effect.forkScoped(
            running.intervene(message, (receipt) =>
              Effect.sync(() => deliveries.push(Option.isSome(receipt))),
            ),
          );
          const during = yield* reopened.request.pipe(Effect.timeoutOption("200 millis"));
          assert(Option.isNone(during), "the failing session sends no operator message");
          assert.isTrue((yield* Fiber.join(intervening)).queued);
          yield* Deferred.succeed(release, undefined);
          const error = yield* running.result.pipe(Effect.flip);
          assert.strictEqual(error._tag, "SessionOperationError");
          assert.include(error.message, "status 500");
          const after = yield* reopened.request.pipe(Effect.timeoutOption("200 millis"));
          assert(Option.isNone(after), "the failed session sends no operator message");
          assert.deepStrictEqual(deliveries, []);
        }).pipe(Effect.scoped);
        assert.deepStrictEqual(deliveries, [false]);
      }),
  );

  it.live(
    "fails the session at the continuation limit when a child restored with three recent continuations loses its bridge",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { server, bridge, running } = yield* launched(
          "OLD",
          ChildRequest.make({ ...remoteRequest, continuations: [now, now, now] }),
        );
        yield* server.bridges;
        yield* bridge.lose(lost);
        yield* server.bridges;
        const error = yield* running.result.pipe(Effect.flip);
        assert.strictEqual(error._tag, "ContinuationLimitError");
        assert.strictEqual(
          error.message,
          "The child reached its limit of three continuations within ten minutes",
        );
      }).pipe(Effect.scoped),
  );

  it.live("ends the call in flight as interrupted when a remote bridge is lost", () =>
    Effect.gen(function* () {
      const { server, bridge, running, seen } = yield* launched("OLD", remoteRequest);
      yield* server.bridges;
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges;
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* reopened.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
      const finished = seen.flatMap((value) =>
        value._tag === "ToolFinished"
          ? [{ callId: value.callId, tool: value.tool, isError: value.isError }]
          : [],
      );
      assert.deepStrictEqual(finished, [{ callId: "call_1", tool: "shell", isError: true }]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "ends the wait for the lost bridge's background work before its limit returns the answer",
    () =>
      Effect.gen(function* () {
        const request = ChildRequest.make({
          ...remoteRequest,
          maxBackgroundWaitMinutes: Option.some(1),
        });
        const { server, bridge, running, until } = yield* launched("OLD", request);
        for (const line of answeredWithBackground) yield* bridge.emit(line);
        yield* until("BackgroundWorkUpdated");
        yield* server.bridges;
        yield* bridge.lose(lost);
        const reopened = yield* server.bridges;
        const continued = yield* reopened.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
        // The wait limit of the lost bridge's answer passes before the continuation's turn starts.
        yield* TestClock.adjust("2 minutes");
        for (const line of [
          event("session.inbox.enqueued", { inboxID: "msg_continue" }),
          ...execution("msg_continue", "AFTER"),
        ])
          yield* reopened.emit(line);
        const result = yield* running.result;
        assert.strictEqual(result.message, "AFTER");
      }).pipe(Effect.scoped),
  );

  it.effect("ends the wait for the lost bridge's background work before the reopen", () =>
    Effect.gen(function* () {
      const request = ChildRequest.make({
        ...remoteRequest,
        maxBackgroundWaitMinutes: Option.some(1),
      });
      const reopening = yield* Deferred.make<void>();
      const reopen = yield* Deferred.make<void>();
      const { server, bridge, running, until } = yield* launched("OLD", request, {
        beforeOpen: (index) =>
          index === 0
            ? Effect.void
            : Deferred.succeed(reopening, undefined).pipe(Effect.andThen(Deferred.await(reopen))),
      });
      for (const line of answeredWithBackground) yield* bridge.emit(line);
      yield* until("BackgroundWorkUpdated");
      yield* server.bridges;
      yield* bridge.lose(lost);
      yield* Deferred.await(reopening);
      // The wait limit of the lost bridge's answer passes while the new bridge opens.
      yield* TestClock.adjust("2 minutes");
      const result = yield* Effect.forkChild(running.result);
      yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the lost bridge's answer isn't returned");
      yield* Deferred.succeed(reopen, undefined);
      const reopened = yield* server.bridges;
      const continued = yield* reopened.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* reopened.emit(line);
      assert.strictEqual((yield* Fiber.join(result)).message, "AFTER");
    }).pipe(Effect.scoped),
  );

  it.live(
    "reopens a remote session without a retry when the bridge is lost during a done check",
    () =>
      Effect.gen(function* () {
        const { server, bridge } = yield* launched("OLD", remoteRequest);
        const first = yield* server.bridges;
        assert.strictEqual(first, bridge);
        yield* bridge.holdNext("jobs");
        for (const line of firstExecutionEnds) yield* bridge.emit(line);
        const jobs = yield* bridge.request;
        assert(jobs.path.startsWith("/api/experimental/job"));
        yield* bridge.lose(lost);
        // The first retry would wait about a second.
        const reopened = yield* server.bridges.pipe(Effect.timeoutOption("500 millis"));
        assert(Option.isSome(reopened), "the session reopens on a new bridge");
        const continued = yield* reopened.value.request.pipe(Effect.timeoutOption("500 millis"));
        assert(
          Option.isSome(continued),
          "the continuation prompt arrives within the first backoff",
        );
        assertPrompt(continued.value, CONTINUATION_MESSAGE);
      }).pipe(Effect.scoped),
  );

  it.live(
    "fails the session with the bridge's loss when a local bridge stops during a done check",
    () =>
      Effect.gen(function* () {
        const { bridge, running } = yield* launched("OLD");
        yield* bridge.holdNext("jobs");
        for (const line of firstExecutionEnds) yield* bridge.emit(line);
        const jobs = yield* bridge.request;
        assert(jobs.path.startsWith("/api/experimental/job"));
        yield* bridge.lose(lost);
        const failure = yield* running.result.pipe(Effect.flip, Effect.timeoutOption("500 millis"));
        assert(Option.isSome(failure), "the session fails within the first backoff");
        assert(failure.value._tag === "SessionOperationError");
        assert.strictEqual(failure.value.message, lost.message);
      }).pipe(Effect.scoped),
  );

  it.live(
    "reopens a remote session when the bridge is lost during a done check that runs in a task",
    () =>
      Effect.gen(function* () {
        const { server, bridge, running } = yield* launched("OLD", remoteRequest);
        const first = yield* server.bridges;
        assert.strictEqual(first, bridge);
        yield* forkedCheck(bridge, running, "jobs");
        yield* bridge.lose(lost);
        const reopened = yield* server.bridges.pipe(Effect.timeoutOption("500 millis"));
        assert(Option.isSome(reopened), "the session reopens on a new bridge");
        const continued = yield* reopened.value.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* reopened.value.reply(continued, 200, { data: { id: "msg_continue" } });
        for (const line of [
          event("session.inbox.enqueued", { inboxID: "msg_continue" }),
          ...execution("msg_continue", "AFTER"),
        ])
          yield* reopened.value.emit(line);
        const result = yield* running.result;
        assert.strictEqual(result.message, "AFTER");
      }).pipe(Effect.scoped),
  );

  it.live("doesn't run a done check from before a restart on the reopened session", () =>
    Effect.gen(function* () {
      const { server, bridge, running } = yield* launched("OLD", remoteRequest);
      const first = yield* server.bridges;
      assert.strictEqual(first, bridge);
      const jobs = yield* forkedCheck(bridge, running, "jobs");
      // The task's jobs read fails once; its retry waits about a second.
      yield* bridge.reply(jobs, 503, { message: "OpenCode is busy" });
      yield* Effect.sleep("50 millis");
      yield* bridge.lose(lost);
      const reopened = yield* server.bridges.pipe(Effect.timeoutOption("500 millis"));
      assert(Option.isSome(reopened), "the session reopens on a new bridge");
      const continued = yield* reopened.value.request;
      assertPrompt(continued, CONTINUATION_MESSAGE);
      yield* reopened.value.reply(continued, 200, { data: { id: "msg_continue" } });
      // The task's retry runs about a second after the 503.
      const early = yield* running.result.pipe(Effect.exit, Effect.timeoutOption("2 seconds"));
      assert(
        Option.isNone(early),
        "the task's retry neither fails nor answers the reopened session",
      );
      const reads = yield* reopened.value.answered;
      assert(
        !reads.some(({ path }) => path.startsWith("/api/experimental/job")),
        "the task doesn't read the reopened bridge",
      );
      for (const line of [
        event("session.inbox.enqueued", { inboxID: "msg_continue" }),
        ...execution("msg_continue", "AFTER"),
      ])
        yield* reopened.value.emit(line);
      const result = yield* running.result;
      assert.strictEqual(result.message, "AFTER");
    }).pipe(Effect.scoped),
  );

  // Between its last read and its answer, a done check waits only for the conversation's lock,
  // which no recovery holds across a reopen. The tests answer the last read just before and just
  // after the loss.
  for (const order of ["answered before the loss", "lost before the answer"] as const)
    it.live(`doesn't answer for the reopened session from a done check: ${order}`, () =>
      Effect.gen(function* () {
        const reopening = yield* Deferred.make<void>();
        const reopen = yield* Deferred.make<void>();
        const { server, bridge, running } = yield* launched("OLD", remoteRequest, {
          beforeOpen: (index) =>
            index === 0
              ? Effect.void
              : Deferred.succeed(reopening, undefined).pipe(Effect.andThen(Deferred.await(reopen))),
        });
        yield* server.bridges;
        const active = yield* forkedCheck(bridge, running, "active");
        if (order === "answered before the loss") {
          yield* bridge.reply(active, 200, { data: {} });
          yield* bridge.lose(lost);
          const result = yield* running.result;
          assert.strictEqual(result.message, "FIRST");
          const reopened = yield* Deferred.await(reopening).pipe(
            Effect.timeoutOption("200 millis"),
          );
          assert(Option.isNone(reopened), "the ended session doesn't reopen its bridge");
          return;
        }
        yield* bridge.lose(lost);
        yield* bridge.reply(active, 200, { data: {} });
        yield* Deferred.await(reopening);
        const early = yield* running.result.pipe(Effect.exit, Effect.timeoutOption("200 millis"));
        assert(Option.isNone(early), "the check doesn't answer during the reopen");
        yield* Deferred.succeed(reopen, undefined);
        const reopened = yield* server.bridges;
        const continued = yield* reopened.request;
        assertPrompt(continued, CONTINUATION_MESSAGE);
        yield* reopened.reply(continued, 200, { data: { id: "msg_continue" } });
        const posted = yield* running.result.pipe(Effect.exit, Effect.timeoutOption("200 millis"));
        assert(Option.isNone(posted), "the check doesn't answer for the reopened session");
        for (const line of [
          event("session.inbox.enqueued", { inboxID: "msg_continue" }),
          ...execution("msg_continue", "AFTER"),
        ])
          yield* reopened.emit(line);
        const result = yield* running.result;
        assert.strictEqual(result.message, "AFTER");
      }).pipe(Effect.scoped),
    );

  it.live(
    "fails the session with the bridge's loss when a local bridge stops during a done check that runs in a task",
    () =>
      Effect.gen(function* () {
        const { bridge, running } = yield* launched("OLD");
        yield* forkedCheck(bridge, running, "jobs");
        yield* bridge.lose(lost);
        const failure = yield* running.result.pipe(Effect.flip, Effect.timeoutOption("500 millis"));
        assert(Option.isSome(failure), "the session fails");
        assert(failure.value._tag === "SessionOperationError");
        assert.strictEqual(failure.value.message, lost.message);
      }).pipe(Effect.scoped),
  );
});

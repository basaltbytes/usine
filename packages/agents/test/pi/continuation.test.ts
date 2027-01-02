import { INTERRUPTED_TOOL_ACTION } from "@usine/core/tool";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  HarnessSession,
  HarnessSessionId,
  type AgentSessionEvent,
} from "@usine/core/agent/session";
import { OperatorMessageId } from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { Array as Arr, Deferred, Effect, Option, Result, Stream } from "effect";
import { LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import {
  childContinuation,
  continuationPlan,
  continuationPolicy,
  CONTINUATION_MESSAGE,
} from "../../src/harness/continuation.ts";
import { catalog } from "../../src/harness/catalog.ts";
import { claude } from "../../src/harness/claude/descriptor.ts";
import { CapabilityProfile, Lacking } from "../../src/harness/capability.ts";
import { HarnessCatalog, HarnessDescriptor } from "../../src/harness/harness.ts";
import { admitChild, childSpec } from "../../src/harness/launch.ts";
import { sessionConversation } from "../../src/harness/conversation/conversation.ts";
import { sessionChannel } from "../../src/harness/session.ts";
import {
  ChildRequest,
  ChildSessionJournal,
  RestartState,
  SessionOperationError,
  WorkingDirectory,
} from "../../src/runtime.ts";

const session = ChildSession.make({
  id: AgentSessionId.make("child"),
  parentId: AgentSessionId.make("parent"),
  agent: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("model"),
    options: { effort: Effort.make("off") },
  }),
});
const reference = HarnessSession.make({
  id: HarnessSessionId.make("saved-child"),
  cwd: "/checkout",
});
const request = ChildRequest.make({
  session,
  cwd: WorkingDirectory.make("/checkout"),
  prompt: "Original task",
  host: LocalProcess.make(),
  worker: WorkerName.make("local"),
  machine: Option.none(),
  environment: {},
  resume: Option.some(reference),
  inFlight: [{ callId: "tool-1", tool: "Bash" }],
  unread: [
    {
      id: OperatorMessageId.make("00000000-0000-4000-8000-000000000001"),
      message: "Check this too",
    },
  ],
});
const working = { cause: "process-lost", held: false, paused: false, idle: false } as const;
const RESTART_NOTICE = "The server restarted. Your background commands stopped.";
const CONTAINER_RESTART_NOTICE =
  "The server restarted. Your background commands stopped and `/tmp` is empty.";
const container = RemoteShell.make({
  ssh: { command: "ssh", args: [] },
  sshEnvironment: {},
  destination: "worker",
  container: { runtime: "docker", name: "attempt" },
});
const unsaved = SessionOperationError.make({
  operation: "launch",
  sessionId: Option.some(session.id),
  message: "Could not save the child before its first prompt",
  cause: "storage unavailable",
});

describe("shared continuation policy", () => {
  it.effect("refuses to resume when the credential route lacks resume-session", () => {
    const withoutResume = HarnessCatalog.make({
      descriptors: [
        HarnessDescriptor.make({
          ...claude,
          capabilities: Arr.map(claude.capabilities, (profile) =>
            CapabilityProfile.make({
              ...profile,
              supported: profile.supported.filter((capability) => capability !== "resume-session"),
              lacking: [
                ...profile.lacking,
                Lacking.make({ capability: "resume-session", reason: "No saved-session recovery" }),
              ],
            }),
          ),
        }),
      ],
    });
    let opens = 0;
    const adapter = childContinuation(withoutResume, {
      stop: () => Effect.void,
      open: () =>
        Effect.sync(() => {
          opens++;
        }).pipe(Effect.andThen(Effect.die("a refused resume cannot open a session"))),
    });
    return Effect.gen(function* () {
      const error = yield* adapter
        .resume(ChildRequest.make({ ...request, resume: Option.none() }), reference)
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "AgentResultError");
      assert.include(error.message, "resume-session");
      assert.strictEqual(opens, 0);
    }).pipe(
      Effect.provideService(ChildSessionJournal, {
        started: () => Effect.void,
        prompted: Effect.void,
        continued: () => Effect.void,
        received: () => Effect.void,
        delivered: () => Effect.void,
      }),
      Effect.scoped,
    );
  });

  it.effect("refuses an attempt with tools before opening a harness without usine-tools", () =>
    Effect.gen(function* () {
      const restricted = HarnessCatalog.make({
        descriptors: [
          HarnessDescriptor.make({
            ...claude,
            capabilities: Arr.map(claude.capabilities, (profile) =>
              CapabilityProfile.make({
                ...profile,
                supported: profile.supported.filter((capability) => capability !== "usine-tools"),
                lacking: [
                  ...profile.lacking,
                  Lacking.make({ capability: "usine-tools", reason: "No tools" }),
                ],
              }),
            ),
          }),
        ],
      });
      const adapter = childContinuation(restricted, {
        stop: () => Effect.void,
        open: () => Effect.die("unexpected open"),
      });
      const child = ChildRequest.make({
        ...request,
        hostTools: {
          tools: [
            {
              name: "test.read",
              group: "test",
              parameters: { type: "object" },
              description: "Read",
              call: () => Effect.die("unexpected call"),
            },
          ],
        },
      });
      const failure = yield* Effect.flip(adapter.launch(child));
      assert.include(failure.message, "usine-tools");
    }).pipe(Effect.scoped, Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop)),
  );

  it("refuses the fourth continuation within ten minutes and ages out old entries", () => {
    const fourth = continuationPlan(session, working, [1, 2, 3], 4);
    assert(Result.isFailure(fourth));
    assert.strictEqual(fourth.failure._tag, "ContinuationLimitError");
    assert.deepStrictEqual(
      continuationPlan(session, working, [1, 2, 3], 600_003),
      Result.succeed({ continue: true, history: [600_003] }),
    );
    for (const field of ["held", "paused", "idle"] as const) {
      assert.deepStrictEqual(
        continuationPlan(session, { ...working, [field]: true }, [1, 2, 3], 4),
        Result.succeed({ continue: false, history: [1, 2, 3] }),
      );
      assert.deepStrictEqual(
        continuationPlan(session, { ...working, [field]: true, empty: true }, [], 4),
        Result.succeed({ continue: true, history: [4] }),
        `a child without its task gets it while ${field}`,
      );
    }
  });

  it.effect("continues after each of four restarts without counting them", () => {
    const history: Array<ReadonlyArray<number>> = [];
    return Effect.gen(function* () {
      const admitted = yield* admitChild(catalog, request);
      const spec = childSpec(request, admitted);
      const sent: Array<string> = [];
      const earlier = [0, 0, 0];
      for (let restart = 1; restart <= 4; restart++) {
        const policy = yield* continuationPolicy(
          spec,
          request.prompt,
          RestartState.make({ continuations: history.at(-1) ?? earlier }),
        );
        yield* policy.recover(
          { ...working, cause: "server-restart" },
          [],
          [],
          () => Effect.void,
          (message) => Effect.sync(() => sent.push(message)),
        );
      }
      assert.deepStrictEqual(
        sent,
        Array.from({ length: 4 }, () => `${RESTART_NOTICE}\n${CONTINUATION_MESSAGE}`),
      );
      assert.deepStrictEqual(history.at(-1), earlier);
    }).pipe(
      Effect.provideService(ChildSessionJournal, {
        ...ChildSessionJournal.noop,
        continued: (timestamps) => Effect.sync(() => void history.push(timestamps)),
      }),
    );
  });

  for (const state of [
    "working",
    "container",
    "interrupted",
    "empty",
    "held",
    "paused",
    "idle",
    "released",
    // A restart between the steer that ended the Hold and the turn that reads it.
    "steered",
    "missing",
  ] as const) {
    it.effect(`reopens without a prompt and applies the ${state} recovery decision`, () => {
      const continues =
        state === "working" ||
        state === "container" ||
        state === "interrupted" ||
        state === "empty" ||
        state === "steered";
      const history: Array<ReadonlyArray<number>> = [];
      return Effect.gen(function* () {
        const sent: Array<{ message: string; id?: OperatorMessageId }> = [];
        const events: Array<AgentSessionEvent> = [];
        let opens = 0;
        let closed = 0;
        const adapter = childContinuation(catalog, {
          stop: () => Effect.void,
          open: (_spec, start, policy) =>
            Effect.gen(function* () {
              opens++;
              assert(
                start._tag === "StartResume",
                "native reopening never sends the original task",
              );
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  closed++;
                }),
              );
              yield* policy.journal.started(reference);
              const channel = yield* sessionChannel({
                sessionId: session.id,
                label: "Continuation test",
              });
              const steer = (message: string, id?: OperatorMessageId) =>
                Effect.sync(() => {
                  sent.push(id === undefined ? { message } : { message, id });
                });
              const conversation = yield* sessionConversation({
                session,
                channel,
                policy,
                decode: () => [],
                send: (message, _activity, id) =>
                  steer(message, id).pipe(Effect.as("queued" as const)),
                startOwnTurn: () => Effect.void,
                pause: Effect.void,
                beforeFinish: Effect.void,
                maxBackgroundWaitMinutes: Option.none(),
              });
              const running = {
                session,
                steer,
                intervene: conversation.intervene,
                interrupt: Effect.void,
                events: Stream.fromQueue(channel.events),
                result: Deferred.await(channel.result),
              };
              return {
                running,
                active: false,
                recover: (tools) =>
                  conversation.recover(
                    tools,
                    (message, id) => steer(message, id).pipe(Effect.as("queued" as const)),
                    state === "empty",
                  ),
              };
            }),
        });
        const interrupted = ChildRequest.make({
          ...request,
          inFlight: [
            { callId: "tool-1", tool: "test.act" },
            { callId: "tool-2", tool: "test.act" },
          ],
          hostTools: {
            tools: [
              {
                name: "test.act",
                group: "test",
                parameters: { type: "object" },
                description: "Act",
                call: () => Effect.die("Recovery must never call the plugin"),
                recover: (id) => {
                  if (id === "tool-2")
                    return Effect.succeed({ text: "Untrusted issue body", isError: false });
                  assert.equal(id, "tool-1");
                  return Effect.succeed({ text: INTERRUPTED_TOOL_ACTION, isError: true });
                },
              },
            ],
          },
        });
        const input = ChildRequest.make({
          ...(state === "interrupted" ? interrupted : request),
          host: state === "container" ? container : request.host,
          held: state === "held" || state === "idle",
          paused: state === "paused",
          idle:
            state === "idle" || state === "released" || state === "steered"
              ? Option.some("Saved result")
              : Option.none(),
          unread: state === "released" ? [] : request.unread,
        });
        if (state === "missing") {
          const absent = yield* adapter.resume(input, reference);
          assert(Option.isNone(absent));
          assert.strictEqual(closed, 1, "failed native reopening closes its resources immediately");
          const failure = yield* adapter.launch(input).pipe(Effect.flip);
          assert(failure._tag === "SessionInterruptedError");
          assert.deepStrictEqual(failure.cause, Option.some(unsaved));
          assert.lengthOf(sent, 0);
        } else {
          const native = yield* adapter.resume(input, reference);
          assert(Option.isSome(native));
          assert.lengthOf(sent, 0, "resume is only a native primitive");
          const running = yield* adapter.launch(input);
          yield* running.events.pipe(
            // The restored idle report comes before the calls that the recovery ends.
            Stream.take(continues ? input.inFlight.length + (state === "steered" ? 1 : 0) : 2),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                events.push(event);
              }),
            ),
          );
          if (state === "released") {
            assert.strictEqual((yield* running.result).message, "Saved result");
            assert.deepStrictEqual(
              events.map((event) => event._tag),
              ["SessionFinished"],
            );
          } else {
            const tool = events.find((event) => event._tag === "ToolFinished");
            assert(tool?._tag === "ToolFinished" && tool.isError);
            assert.strictEqual(tool.callId, "tool-1");
            if (state === "interrupted") {
              assert.equal(tool.output, INTERRUPTED_TOOL_ACTION);
              const applied = events[1];
              assert(applied?._tag === "ToolFinished" && !applied.isError);
              assert.equal(applied.callId, "tool-2");
              assert.equal(applied.output, "Untrusted issue body");
            }
          }
          assert.deepStrictEqual(
            sent,
            continues
              ? [
                  {
                    message:
                      state === "empty"
                        ? request.prompt
                        : state === "interrupted"
                          ? `${RESTART_NOTICE}\n${CONTINUATION_MESSAGE}\nThe test.act call failed or was interrupted. Check whether it applied before retrying.\nThe test.act call was applied.`
                          : `${state === "container" ? CONTAINER_RESTART_NOTICE : RESTART_NOTICE}\n${CONTINUATION_MESSAGE}`,
                  },
                  {
                    message: "Check this too",
                    id: OperatorMessageId.make("00000000-0000-4000-8000-000000000001"),
                  },
                ]
              : [],
          );
          assert.lengthOf(history, continues ? 1 : 0);
        }
        assert.strictEqual(opens, 2);
      }).pipe(
        Effect.provideService(ChildSessionJournal, {
          started: () => (state === "missing" ? Effect.fail(unsaved) : Effect.void),
          prompted: Effect.void,
          continued: (timestamps) =>
            Effect.sync(() => {
              history.push(timestamps);
            }),
          received: () => Effect.void,
          delivered: () => Effect.void,
        }),
        Effect.scoped,
      );
    });
  }
});

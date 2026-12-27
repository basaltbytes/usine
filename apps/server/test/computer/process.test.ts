// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LocalProcess } from "@usine/agents/child-host";
import { catalog } from "@usine/agents/harness";
import type { NativeSession } from "@usine/agents/harness/contract";
import type { HarnessRuntime } from "@usine/agents/harness/node";
import { Harnesses } from "@usine/agents/harness/registry";
import { AgentResultError, SessionResult, WorkingDirectory } from "@usine/agents/runtime";
import {
  type HostToolResult,
  SupervisorSeat,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import {
  type ComputerMessage,
  decodeComputerFrame,
  encodeComputerFrame,
  encodeInstanceFrame,
  type InstanceMessage,
  LINK_MAX_CALLS,
  LINK_MAX_FRAME_BYTES,
  LINK_MAX_TURNS,
  LINK_PATH,
  LINK_PING_MILLIS,
  type TurnRequest,
} from "@usine/api/computer/link";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  SessionStarted,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { InterventionState } from "@usine/core/attempt/channel";
import { ComputerName } from "@usine/core/computer";
import {
  Attachment,
  AttachmentId,
  ConversationId,
  MAX_ATTACHMENT_BYTES,
  TurnId,
} from "@usine/core/conversation";
import { WorkerName } from "@usine/core/worker";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  type Schema,
  type Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { dataFolder, webSocketConstructorLayer } from "../../src/computer/cli.ts";
import { instanceAt } from "../../src/computer/instance.ts";
import { keepLinked } from "../../src/computer/link.ts";
import { linkTurns, type TurnPlace } from "../../src/computer/turns.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { brain, laptopId, localServer, repository, revision } from "./fixture.ts";

const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  webSocketConstructorLayer,
  Layer.mock(Harnesses)({ catalog }),
]);
const token = Redacted.make("the-token");

/** Answers each request with `handler` on a local port, and returns the server's origin. */
const listen = Effect.fn(function* (
  handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >,
) {
  const { server, origin } = yield* localServer;
  yield* server.serve(handler);
  return ServerOrigin.make(origin);
});

/** A computer whose turns wait for a check that never ends, which `checking` runs first. */
const waitingPlace = (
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

const openSeat = (id: string): TurnRequest => ({
  _tag: "OpenSeat",
  turn: TurnId.make(id),
  conversation: ConversationId.make(`conversation-${id}`),
  session: AgentSessionId.make(`conversation-${id}`),
  brain,
  sources: [],
  attachments: [],
  saved: Option.none(),
});

describe("the turns of a computer", () => {
  it.live(
    "open once each, wait for a place beyond those that run, and are refused beyond that",
    () =>
      Effect.gen(function* () {
        const checks = yield* Queue.unbounded<"check">();
        const sent = yield* Queue.unbounded<ComputerMessage>();
        const { receive } = yield* linkTurns(
          waitingPlace(Effect.succeed([]), Queue.offer(checks, "check")),
          (message) => Effect.asVoid(Queue.offer(sent, message)),
        );
        const expectNoCheck = Effect.map(Queue.size(checks), (more) => assert.strictEqual(more, 0));
        const ids = Array.from({ length: 2 * LINK_MAX_TURNS }, (_, index) => `turn-${index}`);
        yield* Effect.forEach(ids, (id) => receive(openSeat(id)));
        yield* receive(openSeat("turn-0"));
        yield* receive(openSeat("one-more"));
        const refused = yield* Queue.take(sent);
        assert(refused._tag === "SeatRefused");
        assert.strictEqual(refused.turn, TurnId.make("one-more"));
        yield* Effect.replicateEffect(Queue.take(checks), LINK_MAX_TURNS);
        yield* expectNoCheck;

        // A closed turn makes room for one of the half that waits.
        yield* receive({ _tag: "CloseSeat", turn: TurnId.make("turn-0") });
        yield* Queue.take(checks);
        yield* expectNoCheck;
        const more = yield* Queue.size(sent);
        assert.strictEqual(more, 0);
      }).pipe(Effect.scoped, platform),
  );
});

/** Codex sessions that call their first tool `count` times at once, and never answer. */
const callingRuntime = (count: number): HarnessRuntime => ({
  id: brain.harness,
  open: (_spec, _start, _continuation, tools) => {
    const [tool] = tools === undefined || Effect.isEffect(tools) ? [] : tools.tools;
    if (tool === undefined) return Effect.die("The session has no tool");
    return Effect.replicateEffect(tool.call({}, Option.none()), count, {
      concurrency: "unbounded",
    }).pipe(Effect.andThen(Effect.never));
  },
  complete: () => Effect.die("The turn calls only open"),
  stop: () => Effect.die("The turn calls only open"),
  preflight: () => Effect.die("The turn calls only open"),
});

const seatIn = (cwd: string) =>
  SupervisorSeat.make({
    host: LocalProcess.make(),
    placement: "computer",
    worker: WorkerName.make("computer"),
    cwd: WorkingDirectory.make(cwd),
    environment: {},
    credential: "host-login",
    restored: false,
  });

it.live("a computer forwards only so many tool calls of a turn at once", () =>
  Effect.gen(function* () {
    const seat = seatIn("/conversation");
    const place = waitingPlace(Effect.succeed([]));
    const sent = yield* Queue.unbounded<ComputerMessage>();
    const { receive } = yield* linkTurns(
      {
        ...place,
        seats: {
          ...place.seats,
          brainUnavailable: () => Effect.succeedNone,
          open: () => Effect.succeed(seat),
        },
      },
      (message) => Effect.asVoid(Queue.offer(sent, message)),
    );
    const turn = TurnId.make("turn-1");
    yield* receive(openSeat(turn));
    const opened = yield* Queue.take(sent);
    assert.strictEqual(opened._tag, "SeatOpened");
    const slow = { name: "slow", description: "Waits", parameters: { type: "object" } };
    yield* receive({
      _tag: "RunTurn",
      turn,
      prompt: "Hello",
      resume: false,
      usage: Option.none(),
      tools: [slow],
    });
    const calls = yield* Effect.replicateEffect(Queue.take(sent), LINK_MAX_CALLS);
    yield* Effect.sleep("50 millis");
    const more = yield* Queue.size(sent);
    assert.strictEqual(more, 0, "the other calls wait on the computer");
    const [first] = calls;
    assert(first?._tag === "ToolCalled");
    yield* receive({ _tag: "ToolReturned", turn, call: first.call, isError: false, text: "done" });
    const next = yield* Queue.take(sent);
    assert.strictEqual(next._tag, "ToolCalled");
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      Layer.mock(Harnesses)({
        catalog,
        runtime: () => Effect.succeed(callingRuntime(LINK_MAX_CALLS + 1)),
      }),
    ]),
  ),
);

describe("the member's home folder in the frames of a turn", () => {
  const home = "/Users/ada.lovelace";
  const realHome = "/private/ada";
  const cwd = `${home}/.usine/computer/usine.example.com/conversations/c1`;
  const saved = HarnessSession.make({
    id: HarnessSessionId.make("thread-1"),
    cwd,
    home: Option.some(`${home}/.codex`),
  });
  const turn = TurnId.make("turn-1");

  /**
   * A Codex session that reports events with `output` as a tool's result, calls its first tool with
   * `input`, and then answers, or fails when `fails` is true. `returned` gets the tool's result.
   */
  const reportingRuntime = (script: {
    readonly output: Schema.Json;
    readonly input: Schema.Json;
    readonly fails: boolean;
    readonly returned: Queue.Queue<HostToolResult>;
  }): HarnessRuntime => ({
    ...callingRuntime(0),
    open: (spec, _start, _continuation, tools) => {
      const [tool] = tools === undefined || Effect.isEffect(tools) ? [] : tools.tools;
      if (tool === undefined) return Effect.die("The session has no tool");
      const { session } = spec;
      const called = { session, callId: "call-1", tool: "Read" };
      const message = `Read ${home}/a.md.`;
      return Effect.succeed({
        running: {
          session,
          events: Stream.make(
            SessionStarted.make({ session, harnessSession: Option.some(saved) }),
            ToolStarted.make({ ...called, input: { file_path: `${cwd}/README.md` } }),
            ToolFinished.make({ ...called, output: script.output, isError: false }),
            TextOutput.make({ session, text: message }),
          ),
          result: tool.call(script.input, Option.none()).pipe(
            Effect.flatMap((result) => Queue.offer(script.returned, result)),
            Effect.andThen(
              script.fails
                ? Effect.fail(AgentResultError.make({ sessionId: Option.none(), message }))
                : Effect.succeed(SessionResult.make({ message })),
            ),
          ),
          interrupt: Effect.void,
          intervene: () => Effect.succeed(InterventionState.make({ held: false, paused: false })),
        },
        active: false,
        recover: () => Effect.void,
      } satisfies NativeSession);
    },
  });

  /** Runs a turn of `reportingRuntime`, and returns its frames by name and the tool's result. */
  const framesOf = Effect.fn(function* (script: {
    readonly output?: Schema.Json;
    readonly input?: Schema.Json;
    readonly fails?: boolean;
  }) {
    const sent = yield* Queue.unbounded<ComputerMessage>();
    const returned = yield* Queue.unbounded<HostToolResult>();
    const { output = null, input = {}, fails = false } = script;
    const runtime = reportingRuntime({ output, input, fails, returned });
    const place = waitingPlace(Effect.succeed([]));
    const frames = new Map<string, string>();
    yield* Effect.gen(function* () {
      const { receive } = yield* linkTurns(
        {
          ...place,
          seats: {
            ...place.seats,
            brainUnavailable: () => Effect.succeedNone,
            open: () => Effect.succeed(seatIn(cwd)),
          },
          homes: [home, realHome],
        },
        (message) => Effect.asVoid(Queue.offer(sent, message)),
      );
      yield* receive(openSeat(turn));
      yield* receive({
        _tag: "RunTurn",
        turn,
        prompt: "Hello",
        resume: false,
        usage: Option.none(),
        tools: [{ name: "comment", description: "Comments", parameters: { type: "object" } }],
      });
      while (!frames.has("TurnAnswered") && !frames.has("TurnFailed")) {
        const message = yield* Queue.take(sent);
        const frame = yield* encodeComputerFrame(message);
        frames.set(message._tag === "TurnEmitted" ? message.event._tag : message._tag, frame);
        if (message._tag === "ToolCalled")
          yield* receive({
            _tag: "ToolReturned",
            turn,
            call: message.call,
            isError: false,
            text: "done",
          });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        Layer.mock(Harnesses)({ catalog, runtime: () => Effect.succeed(runtime) }),
      ]),
    );
    const result = yield* Queue.take(returned);
    return { frames, result };
  });

  // Catches a message that skips the replacement, and folders that no longer resume the session.
  it.live("is ~, except in the folders that resume the session", () =>
    Effect.gen(function* () {
      const { frames } = yield* framesOf({
        output: {
          files: [`${home}/a.md`, `file://localhost${home}/c.md`],
          changes: { [`${home}/b.md`]: null },
        },
        input: { body: `See ${home}/a.md` },
      });
      const expected = {
        SessionStarted: '"home":"~/.codex"',
        ToolStarted: '"file_path":"~/.usine/computer/usine.example.com/conversations/c1/README.md"',
        ToolFinished: '"files":["~/a.md","file://localhost~/c.md"],"changes":{"~/b.md":null}',
        TextOutput: '"text":"Read ~/a.md."',
        ToolCalled: '"body":"See ~/a.md"',
      };
      for (const [name, part] of Object.entries(expected)) {
        const frame = frames.get(name) ?? "";
        assert.include(frame, part);
        assert.notInclude(frame, home, name);
      }
      assert.include(frames.get("SeatOpened"), `"cwd":"${cwd}"`);
      const answered = yield* decodeComputerFrame(frames.get("TurnAnswered") ?? "");
      assert(answered._tag === "TurnAnswered");
      assert.strictEqual(answered.message, "Read ~/a.md.");
      assert.deepStrictEqual(answered.session, saved);
    }),
  );

  it.live("is ~ in the reason of a turn that fails", () =>
    Effect.gen(function* () {
      const { frames } = yield* framesOf({ fails: true });
      assert.include(frames.get("TurnFailed"), '"message":"Read ~/a.md."');
    }),
  );

  it.live("is ~ in the reason of a turn that is refused", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<ComputerMessage>();
      const place = waitingPlace(Effect.succeed([]));
      const refusal = SupervisorUnavailable.make({ message: `Can't open ${home}/.codex` });
      const { receive } = yield* linkTurns(
        {
          ...place,
          seats: { ...place.seats, brainUnavailable: () => Effect.succeedSome(refusal) },
          homes: [home],
        },
        (message) => Effect.asVoid(Queue.offer(sent, message)),
      );
      yield* receive(openSeat(turn));
      const refused = yield* Queue.take(sent);
      assert.strictEqual(refused._tag, "SeatRefused");
      const frame = yield* encodeComputerFrame(refused);
      assert.include(frame, `"message":"Can't open ~/.codex"`);
    }).pipe(Effect.scoped, platform),
  );

  // The names of each become the same. A name that is already short keeps its own.
  const short = { "~/a.md": "short", "~/a.md (2)": "full" };
  const sameNames = [
    { files: { [`${home}/a.md`]: "full", "~/a.md": "short" }, shown: short },
    { files: { "~/a.md": "short", [`${home}/a.md`]: "full" }, shown: short },
    {
      files: { [`${home}/a.md`]: "home", [`${realHome}/a.md`]: "real" },
      shown: { "~/a.md": "home", "~/a.md (2)": "real" },
    },
  ];

  // Catches a result that loses the entry of one of two names for the same file.
  it.live("keeps both entries of a result that names a file in two ways", () =>
    Effect.gen(function* () {
      for (const { files, shown } of sameNames) {
        const { frames } = yield* framesOf({ output: files });
        const finished = yield* decodeComputerFrame(frames.get("ToolFinished") ?? "");
        assert(finished._tag === "TurnEmitted" && finished.event._tag === "ToolFinished");
        assert.deepStrictEqual(finished.event.output, shown);
      }
    }),
  );

  // Catches a tool that runs on the instance with one of its arguments missing or renamed.
  it.live("refuses a tool call whose input names a file in two ways", () =>
    Effect.gen(function* () {
      for (const input of sameNames.flatMap(({ files }) => [files, { edits: [files] }])) {
        const { frames, result } = yield* framesOf({ input });
        assert.isFalse(frames.has("ToolCalled"), "the instance doesn't get the call");
        assert.isTrue(result.isError);
        assert.include(result.text, "The tool didn't run.");
      }
    }),
  );
});

describe("the link that a computer opens", () => {
  it.live("closes on a frame larger than any message", () =>
    Effect.gen(function* () {
      const greeted = yield* Queue.unbounded<ComputerMessage["_tag"]>();
      const origin = yield* listen(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers["upgrade"] === undefined)
            return HttpServerResponse.empty({ status: 426 });
          const socket = yield* Effect.orDie(request.upgrade);
          const pull = yield* Socket.readerString(socket);
          const { write } = yield* socket.writer;
          const [hello] = yield* pull;
          const { _tag } = yield* decodeComputerFrame(hello);
          yield* Queue.offer(greeted, _tag);
          // A message that the computer could read, if it took the frame.
          const ping = yield* encodeInstanceFrame({ _tag: "Ping" });
          yield* write(ping.padEnd(LINK_MAX_FRAME_BYTES + 1));
          return yield* Effect.forever(pull);
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
      );
      const instance = yield* instanceAt(origin, token);
      yield* keepLinked(
        { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
        waitingPlace(Effect.succeed([])),
        instance,
      ).pipe(Effect.forkScoped);
      yield* Queue.take(greeted);
      const again = yield* Queue.take(greeted).pipe(Effect.timeout("4 seconds"));
      assert.strictEqual(again, "Hello", "the computer closed the link and opened another");
    }).pipe(Effect.scoped, platform),
  );

  /** Runs a link to an instance that answers `Hello` with `answer`, and returns why it ended. */
  const endedBy = Effect.fn(function* (answer: InstanceMessage) {
    const origin = yield* listen(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = yield* Effect.orDie(request.upgrade);
        const pull = yield* Socket.readerString(socket);
        const { write } = yield* socket.writer;
        yield* pull;
        yield* Effect.flatMap(encodeInstanceFrame(answer), write);
        return yield* Effect.forever(pull);
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
    );
    const instance = yield* instanceAt(origin, token);
    return yield* keepLinked(
      { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
      waitingPlace(Effect.succeed([])),
      instance,
    ).pipe(Effect.flip);
  });

  it.live("ends with what to do when its member has too many computers", () =>
    Effect.gen(function* () {
      const ended = yield* endedBy({ _tag: "LinkEnded", reason: "limit" });
      assert.include(ended.message, "You already have 20 computers on this instance. Remove one");
    }).pipe(Effect.scoped, platform),
  );

  it.live("ends with the side to update when the versions don't match", () =>
    Effect.gen(function* () {
      for (const update of ["computer", "instance"] as const) {
        const ended = yield* endedBy({ _tag: "ProtocolMismatch", update, message: "Update it" });
        assert.strictEqual(ended.reason, `update-${update}`);
      }
    }).pipe(Effect.scoped, platform),
  );

  it.effect("says hello as soon as it opens, and opens again after the instance goes silent", () =>
    Effect.gen(function* () {
      const heard = yield* Queue.unbounded<ComputerMessage>();
      const origin = yield* listen(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers["upgrade"] === undefined)
            return HttpServerResponse.empty({ status: 426 });
          const socket = yield* Effect.orDie(request.upgrade);
          const pull = yield* Socket.readerString(socket);
          const { write } = yield* socket.writer;
          const welcome = yield* encodeInstanceFrame({
            _tag: "Welcome",
            name: ComputerName.make("Laptop"),
          });
          // Welcomes the computer, and never answers again.
          const read = Effect.gen(function* () {
            for (const frame of yield* pull) {
              const message = yield* decodeComputerFrame(frame);
              yield* Queue.offer(heard, message);
              if (message._tag === "Hello") yield* write(welcome);
            }
          });
          return yield* Effect.forever(read);
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
      );
      const instance = yield* instanceAt(origin, token);
      // Longer than an instance waits for `Hello`.
      const inspect = Effect.as(Effect.sleep("40 seconds"), []);
      const linked = yield* keepLinked(
        { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
        waitingPlace(inspect),
        instance,
      ).pipe(Effect.forkScoped);
      const next = (tag: ComputerMessage["_tag"]) =>
        Queue.take(heard).pipe(Effect.repeat({ until: ({ _tag }) => _tag === tag }));
      yield* TestClock.adjust("39 seconds");
      yield* TestClock.withLive(Effect.sleep("100 millis"));
      const early = yield* Queue.size(heard);
      assert.strictEqual(early, 0);
      yield* TestClock.adjust("1 second");
      yield* next("Hello");
      for (let ping = 0; ping < 4; ping += 1) {
        yield* next("Ping");
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
      }
      const again = yield* next("Hello").pipe(Effect.forkScoped);
      yield* TestClock.adjust("10 seconds").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("10 millis"))),
        Effect.repeat({ until: () => again.pollUnsafe() !== undefined }),
      );
      yield* Fiber.interrupt(linked);
    }).pipe(Effect.scoped, platform),
  );
});

describe("the requests of a computer to its instance", () => {
  const conversation = ConversationId.make("conversation-1");
  const note = Attachment.make({
    id: AttachmentId.make("11111111-1111-4111-8111-111111111111"),
    name: "note.txt",
    mediaType: "text/plain",
    size: 1,
  });
  const refusal = { code: "auth.unauthenticated", message: "Sign in to continue." };

  it.live("never follow a redirect to another origin", () =>
    Effect.gen(function* () {
      const reached: Array<string> = [];
      const other = yield* listen(
        Effect.gen(function* () {
          const { url } = yield* HttpServerRequest.HttpServerRequest;
          reached.push(url);
          return HttpServerResponse.jsonUnsafe(refusal, { status: url === LINK_PATH ? 403 : 200 });
        }),
      );
      const origin = yield* listen(
        Effect.gen(function* () {
          const { url } = yield* HttpServerRequest.HttpServerRequest;
          return HttpServerResponse.redirect(`${other}${url}`, { status: 307 });
        }),
      );
      const instance = yield* instanceAt(origin, token);
      const reason = yield* instance.refusal;
      assert.isTrue(Option.isNone(reason), "another origin can't refuse for the instance");
      const attachment = yield* Effect.flip(instance.attachment(conversation, note));
      assert.include(attachment.message, "307");
      const source = yield* instance
        .sources(laptopId)(repository, revision)
        .pipe(Stream.runDrain, Effect.flip);
      assert.include(source.message, "307");
      assert.isEmpty(reached);
    }).pipe(Effect.scoped, platform),
  );

  it.live("take only the attachment that they ask for, with all of its bytes", () =>
    Effect.gen(function* () {
      const other = { ...note, id: AttachmentId.make("22222222-2222-4222-8222-222222222222") };
      const answers = [
        { reference: note, data: "YQ==" },
        { reference: other, data: "YQ==" },
        { reference: { ...note, size: 2 }, data: "YWI=" },
        { reference: note, data: "YWI=" },
      ];
      const origin = yield* listen(
        Effect.sync(() => HttpServerResponse.jsonUnsafe(answers.shift())),
      );
      const instance = yield* instanceAt(origin, token);
      const read = yield* instance.attachment(conversation, note);
      assert.deepStrictEqual(read.reference, note);
      const refused = yield* Effect.replicateEffect(
        Effect.flip(instance.attachment(conversation, note)),
        3,
      );
      for (const { message } of refused) assert.include(message, "another file than attachment");
    }).pipe(Effect.scoped, platform),
  );

  it.live("read a refusal, and no answer larger than an instance sends", () =>
    Effect.gen(function* () {
      const padding = "x".repeat(2 * MAX_ATTACHMENT_BYTES);
      const answers = [refusal, { ...refusal, padding }];
      const origin = yield* listen(
        Effect.sync(() => HttpServerResponse.jsonUnsafe(answers.shift(), { status: 403 })),
      );
      const instance = yield* instanceAt(origin, token);
      const read = yield* instance.refusal;
      assert.deepStrictEqual(read, Option.some(refusal.message));
      const oversized = yield* instance.refusal;
      assert.isTrue(Option.isNone(oversized));
    }).pipe(Effect.scoped, platform),
  );
});

it("keeps the files of each instance in its own folder", () => {
  const origins = ["http://localhost:7443", "https://localhost:7443", "https://localhost_7443"];
  const folders = origins.map((origin) => dataFolder("/home/ada", ServerOrigin.make(origin)));
  assert.strictEqual(new Set(folders).size, origins.length);
  for (const folder of folders) assert.match(folder, /^\/home\/ada\/\.usine\/computer\/[^/]+$/u);
});

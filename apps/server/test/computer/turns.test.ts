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
  LINK_MAX_CALLS,
  LINK_MAX_TURNS,
} from "@usine/api/computer/link";
import {
  HarnessSession,
  HarnessSessionId,
  SessionStarted,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { InterventionState } from "@usine/core/attempt/channel";
import { TurnId } from "@usine/core/conversation";
import { WorkerName } from "@usine/core/worker";
import { Effect, Layer, Option, Queue, type Schema, Stream } from "effect";
import { linkTurns } from "../../src/computer/turns.ts";
import { brain, openSeat, waitingPlace } from "./fixture.ts";

const platform = Effect.provide([NodeServices.layer, Layer.mock(Harnesses)({ catalog })]);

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
   * `input`, and then answers, or fails when `fails` is true. Its own tool reads `file`. `returned`
   * gets the tool's result.
   */
  const reportingRuntime = (script: {
    readonly file: string;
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
            ToolStarted.make({ ...called, input: { file_path: script.file } }),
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
    readonly file?: string;
    readonly output?: Schema.Json;
    readonly input?: Schema.Json;
    readonly fails?: boolean;
  }) {
    const sent = yield* Queue.unbounded<ComputerMessage>();
    const returned = yield* Queue.unbounded<HostToolResult>();
    const { file = `${cwd}/README.md`, output = null, input = {}, fails = false } = script;
    const runtime = reportingRuntime({ file, output, input, fails, returned });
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

  // Catches a file URL that shows the home folder, and another folder with a changed name.
  it.live("is ~ in each form of a local file URL, and stays in another folder's path", () =>
    Effect.gen(function* () {
      const others = [
        `${home} (1)/notes.md`,
        `ls "${home} (1)/notes.md"`,
        `ls "${home} Archive"`,
        `ls "${home}, Jr./notes.md"`,
        `${home}=work/x`,
        `file://[2001:db8::1]${home}/notes.md`,
        `vscode-file://localhost${home}/notes.md`,
      ];
      const input = { paths: others, [`${home} Archive`]: 1, "~ Archive": 2 };
      const { frames } = yield* framesOf({
        output: [
          `file://LOCALHOST${home}/a.md`,
          `FILE://localhost${home}/a.md`,
          `file://localhost${home}#readme`,
          ...others,
        ],
        input,
        file: `${home} (1)/John's notes.md`,
      });
      assert.include(frames.get("ToolStarted"), `"file_path":"${home} (1)/John's notes.md"`);
      const finished = yield* decodeComputerFrame(frames.get("ToolFinished") ?? "");
      assert(finished._tag === "TurnEmitted" && finished.event._tag === "ToolFinished");
      assert.deepStrictEqual(finished.event.output, [
        "file://LOCALHOST~/a.md",
        "FILE://localhost~/a.md",
        "file://localhost~#readme",
        ...others,
      ]);
      const called = yield* decodeComputerFrame(frames.get("ToolCalled") ?? "");
      assert(called._tag === "ToolCalled");
      assert.deepStrictEqual(called.input, input);
    }),
  );

  // Catches a variable of a shell command whose value is taken for a folder with spaces.
  it.live("is ~ in the variable of a shell command", () =>
    Effect.gen(function* () {
      const command = (value: string) =>
        `/bin/bash -lc 'HOME=${value} node scripts/build.mjs' && HOME=${value} node a/b.mjs`;
      const { frames } = yield* framesOf({
        output: { command: command(home) },
        input: { command: command(home) },
      });
      assert.include(frames.get("ToolFinished"), command("~"));
      assert.include(frames.get("ToolCalled"), command("~"));
    }),
  );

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

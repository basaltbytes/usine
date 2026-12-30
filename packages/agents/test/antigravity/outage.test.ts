// @module-tag timing
import { inspect } from "node:util";
import { assert, describe, it } from "@effect/vitest";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { MachineId } from "@usine/core/worker";
import {
  type Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Schema,
  Stream,
} from "effect";
import type { ChildProcess } from "effect/process";
import { TestClock } from "effect/testing";
import {
  antigravityAcpServerLive,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import { StartResume } from "../../src/harness/contract.ts";
import { type HostToolSet, noHostTools } from "../../src/harness/tools.ts";
import { HostLoginLock } from "../../src/runtime.ts";
import { collectLogs } from "../logs.ts";
import {
  acpReply,
  agyCli,
  decodeBase64,
  makeAntigravitySpec,
  makeLoginLock,
  neonBrain,
  openSession,
  remoteProbe,
  sampleSession,
  worker,
} from "./support.ts";

const encoder = new TextEncoder();
const encodeText = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const encodeJson = (message: Schema.Json) => encodeText(message).pipe(Effect.orDie);
const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ data: Schema.String })),
);
const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Int, method: Schema.String })),
);

/** Returns the mode in which `line` runs the process owner of a session, if it does. */
const ownerMode = (line: string) => /'(\w+)' '\/tmp\/workspace\.child-/u.exec(line)?.[1];

/** What a scripted `agy acp` does with a request: it sends messages, or exits with code 137. */
type AgyAnswer = ReadonlyArray<Schema.Json> | "exit";

/**
 * Returns the output of a process owner whose `agy acp` answers each request method with `answer`.
 * A session with host tools runs `agy` behind the MCP bridge, which wraps each message.
 */
const ownerOutput = (
  line: string,
  options: ChildProcess.CommandOptions,
  answer: (method: string, id: number) => AgyAnswer,
): Stream.Stream<Uint8Array> => {
  assert(Predicate.hasProperty(options.stdin, "stream") && Stream.isStream(options.stdin.stream));
  const bridged = !line.includes("'agy' 'acp'");
  let offset = 0;
  const output = (message: Schema.Json) =>
    encodeJson(message).pipe(
      Effect.map((text): Schema.Json => ({
        offset: (offset += 1),
        stdout: Buffer.from(`${text}\n`).toString("base64"),
      })),
    );
  const answers = options.stdin.stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((text) =>
      decodeInput(text).pipe(Option.flatMap(({ data }) => decodeRequest(decodeBase64(data)))),
    ),
    Stream.filter(Option.isSome),
    Stream.map(({ value }) => answer(value.method, value.id)),
    Stream.takeUntil((messages) => messages === "exit"),
    Stream.mapEffect((messages): Effect.Effect<ReadonlyArray<Schema.Json>> =>
      messages === "exit"
        ? Effect.succeed([{ offset: (offset += 1), exitCode: 137, stderrTail: "killed" }])
        : Effect.forEach(messages, (message) =>
            bridged
              ? Effect.flatMap(encodeJson(message), (acp) => output({ bridge: "acp", line: acp }))
              : output(message),
          ),
    ),
    Stream.flatMap((frames) => Stream.fromIterable(frames)),
  );
  const ready: Schema.Json = { offset, ready: true, sequence: 0, retained: false };
  return Stream.make(ready).pipe(
    Stream.concat(
      bridged ? Stream.fromEffect(output({ bridge: "ready", mcpServers: [] })) : Stream.empty,
    ),
    Stream.concat(answers),
    Stream.mapEffect((frame) => encodeJson(frame)),
    Stream.map((frame) => encoder.encode(`${frame}\n`)),
    Stream.orDie,
  );
};

const reply = (method: string, id: number) => ({ jsonrpc: "2.0", id, result: acpReply(method) });

const answerText = (text: string) => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: sampleSession.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  },
});

/** Sends `output` only after `time`. */
const delayed = (time: Duration.Input, output: Stream.Stream<Uint8Array>) =>
  Stream.concat(Effect.sleep(time).pipe(Stream.fromEffect, Stream.drain), output);

const oneTool: HostToolSet = {
  tools: [
    {
      name: "report",
      description: "Reports.",
      parameters: { type: "object" },
      call: () => Effect.die("unused"),
    },
  ],
};

/** The Antigravity runtime whose sessions, preflights, and login lock share one scripted worker. */
const runtimeOn = Effect.fn("OutageTest.runtimeOn")(function* (cli: ReturnType<typeof agyCli>) {
  const { lock, queued } = yield* makeLoginLock;
  const runtime = yield* antigravityRuntime.pipe(
    Effect.provide([
      antigravityAcpServerLive.pipe(Layer.provide(cli.layer)),
      Layer.succeed(HostLoginLock, lock),
      cli.layer,
    ]),
  );
  return { runtime, queued };
});

/** Reopens a saved host-login session on a worker with `cli`. */
const reopenSaved = Effect.fn("OutageTest.reopenSaved")(function* (cli: ReturnType<typeof agyCli>) {
  const { runtime } = yield* runtimeOn(cli);
  const spec = makeAntigravitySpec({ credential: "host-login", remote: true, worker });
  const reference = HarnessSession.make({
    id: HarnessSessionId.make(sampleSession.sessionId),
    cwd: spec.cwd,
    home: Option.none(),
  });
  const reopened = yield* openSession(runtime, spec, StartResume.make({ reference })).pipe(
    Effect.forkScoped,
  );
  return { runtime, reopened };
});

describe("Antigravity sessions on a worker that stops answering", () => {
  for (const { outage, unreachable, readiness } of [
    { outage: "the worker", unreachable: () => true, readiness: "SessionOperationError" },
    {
      outage: "only the ACP server",
      unreachable: (line: string) => line.includes("/tmp/workspace"),
      readiness: "HarnessReady",
    },
  ])
    it.effect(`fails a launch that can't reach ${outage}, then runs the waiting preflight`, () => {
      const logs = collectLogs(["Info"]);
      return Effect.scoped(
        Effect.gen(function* () {
          const cli = agyCli({ status: 0, unreachable });
          const { runtime, queued } = yield* runtimeOn(cli);
          const machine = Option.some(MachineId.make("m-1"));
          const spec = makeAntigravitySpec({
            credential: "host-login",
            remote: true,
            worker,
            machine,
          });
          const launch = yield* openSession(runtime, spec).pipe(Effect.flip, Effect.forkScoped);
          yield* Queue.take(queued);
          const check = yield* runtime
            .preflight(neonBrain(), remoteProbe({ machine }))
            .pipe(Effect.catch(Effect.succeed), Effect.forkScoped);
          yield* Queue.take(queued);
          const probes = () => cli.commands.filter(({ line }) => line.includes("--version"));

          yield* TestClock.adjust("59 seconds");
          assert.isUndefined(launch.pollUnsafe());
          assert.lengthOf(probes(), 0);
          const text = inspect(logs.records, { depth: Infinity, breakLength: Infinity });
          assert.include(
            text,
            "'Waiting for the host login lock to check the Antigravity login', { harness: 'antigravity', worker: 'ssh-worker', machine: 'm-1' }",
          );

          yield* TestClock.adjust("10 seconds");
          const failure = yield* Fiber.join(launch);
          assert.include(failure.message, "within 60 seconds");
          assert.strictEqual((yield* Fiber.join(check))._tag, readiness);
          const attempts = cli.commands.length;
          yield* TestClock.adjust("5 minutes");
          assert.lengthOf(cli.commands, attempts, "the failed launch stops connecting");
        }),
      ).pipe(Effect.provide(logs.layer));
    });

  for (const { credential, tools } of [
    { credential: "host-login", tools: oneTool },
    { credential: "api-key", tools: noHostTools },
  ] as const)
    it.effect(
      `keeps a ${credential} session with ${tools.tools.length} host tools through a 65-second outage during its recovery`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            let state: "up" | "exited" | "down" = "up";
            const cli = agyCli({
              status: 0,
              unreachable: () => state === "down",
              respond: (line, options) => {
                const mode = ownerMode(line);
                // The outage starts between the removal of the lost process and its replacement.
                if (mode === "remove" && state === "exited") state = "down";
                if (mode !== "replace" && mode !== "attach") return Option.none();
                const recovered = state !== "up" || cli.commands.some(isRemoval);
                return Option.some(
                  ownerOutput(line, options, (method, id) => {
                    if (method !== "session/prompt") return [reply(method, id)];
                    if (recovered) return [answerText("Recovered answer"), reply(method, id)];
                    state = "exited";
                    return "exit";
                  }),
                );
              },
            });
            const isRemoval = ({ line }: { readonly line: string }) => ownerMode(line) === "remove";
            const { runtime } = yield* runtimeOn(cli);
            const spec = makeAntigravitySpec({ credential, remote: true, worker });
            const { running } = yield* openSession(runtime, spec, undefined, tools);
            const result = yield* running.result.pipe(Effect.forkScoped);
            yield* TestClock.adjust("3 seconds");
            assert.strictEqual(state, "down");

            const check = yield* runtime
              .preflight(neonBrain(), remoteProbe())
              .pipe(Effect.flip, Effect.forkScoped);
            yield* TestClock.adjust("65 seconds");
            // The recovery released the login lock between two tries.
            const outage = yield* Fiber.join(check);
            assert.include(outage.message, "Can't reach usine@worker.test");
            assert.isUndefined(result.pollUnsafe());

            state = "up";
            yield* TestClock.adjust("30 seconds");
            assert.strictEqual((yield* Fiber.join(result)).message, "Recovered answer");
          }),
        ),
    );

  for (const credential of ["host-login", "api-key"] as const)
    it.effect(
      `returns the answer of a ${credential} turn when each replacement takes 65 seconds to connect`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            let launches = 0;
            const replaced = yield* Queue.unbounded<void>();
            const cli = agyCli({
              status: 0,
              respond: (line, options) => {
                if (ownerMode(line) !== "replace") return Option.none();
                launches += 1;
                if (launches === 1)
                  return Option.some(
                    ownerOutput(line, options, (method, id) =>
                      method === "session/prompt" ? "exit" : [reply(method, id)],
                    ),
                  );
                Queue.offerUnsafe(replaced, undefined);
                return Option.some(
                  delayed(
                    "65 seconds",
                    ownerOutput(line, options, (method, id) =>
                      method === "session/prompt"
                        ? [answerText("Recovered answer"), reply(method, id)]
                        : [reply(method, id)],
                    ),
                  ),
                );
              },
            });
            const { runtime } = yield* runtimeOn(cli);
            const spec = makeAntigravitySpec({ credential, remote: true, worker });
            const { running } = yield* openSession(runtime, spec);
            const result = yield* running.result.pipe(Effect.forkScoped);
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(replaced);

            const check = yield* runtime
              .preflight(neonBrain(), remoteProbe())
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust("30 seconds");
            // Only a host login keeps the preflight waiting, until the first try gives up.
            assert.strictEqual(check.pollUnsafe() === undefined, credential === "host-login");

            yield* TestClock.adjust("5 minutes");
            assert.strictEqual((yield* Fiber.join(check))._tag, "HarnessReady");
            assert.isDefined(result.pollUnsafe(), "the turn is still reopening");
            assert.strictEqual((yield* Fiber.join(result)).message, "Recovered answer");
            assert.strictEqual(launches, 3);
          }),
        ),
    );

  it.effect("reopens a saved session once the worker answers again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let down = true;
        const cli = agyCli({
          status: 0,
          unreachable: () => down,
          respond: (line, options) =>
            ownerMode(line) === "replace"
              ? Option.some(ownerOutput(line, options, (method, id) => [reply(method, id)]))
              : Option.none(),
        });
        const { reopened } = yield* reopenSaved(cli);
        yield* TestClock.adjust("5 minutes");
        assert.isUndefined(reopened.pollUnsafe());
        down = false;
        yield* TestClock.adjust("30 seconds");
        assert.isFalse((yield* Fiber.join(reopened)).active);
      }),
    ),
  );

  for (const { slow, seconds, within, replacements } of [
    { slow: "stop", seconds: 35, within: "5 minutes", replacements: 1 },
    { slow: "remove", seconds: 35, within: "5 minutes", replacements: 1 },
    { slow: "stop", seconds: 605, within: "30 minutes", replacements: 1 },
    { slow: "remove", seconds: 605, within: "30 minutes", replacements: 1 },
    // The first connection times out after 60 seconds.
    { slow: "replace", seconds: 65, within: "5 minutes", replacements: 2 },
    { slow: "replace", seconds: 605, within: "30 minutes", replacements: 5 },
  ] as const)
    it.effect(`reopens a saved session when each ${slow} command takes ${seconds} seconds`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          let busy = true;
          const cli = agyCli({
            status: 0,
            respond: (line, options) => {
              const mode = ownerMode(line);
              const output =
                mode === "replace"
                  ? ownerOutput(line, options, (method, id) => [reply(method, id)])
                  : Stream.empty;
              if (mode === slow && busy) return Option.some(delayed(`${seconds} seconds`, output));
              return mode === "replace" ? Option.some(output) : Option.none();
            },
          });
          const { reopened } = yield* reopenSaved(cli);
          yield* TestClock.adjust(within);
          assert.isDefined(reopened.pollUnsafe(), "the saved session is still not open");
          yield* Fiber.join(reopened);
          busy = false;
          const modes = cli.commands.map(({ line }) => ownerMode(line));
          assert.deepStrictEqual(modes.slice(-3), ["stop", "remove", "replace"]);
          assert.lengthOf(
            modes.filter((mode) => mode === "replace"),
            replacements,
          );
        }),
      ),
    );

  for (const stuck of ["stop", "remove"])
    it.effect(
      `leaves the login free while the ${stuck} command of a reopen hangs, then reopens the session`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            let hangs = true;
            const cli = agyCli({
              status: 0,
              respond: (line, options) => {
                const mode = ownerMode(line);
                if (mode === stuck && hangs) return Option.some(Stream.never);
                return mode === "replace"
                  ? Option.some(ownerOutput(line, options, (method, id) => [reply(method, id)]))
                  : Option.none();
              },
            });
            const { runtime, reopened } = yield* reopenSaved(cli);
            yield* TestClock.adjust("40 minutes");
            assert.isUndefined(reopened.pollUnsafe());
            const modes = cli.commands.map(({ line }) => ownerMode(line));
            assert.notInclude(modes, "replace", "nothing confirmed that the old process stopped");
            const check = yield* runtime
              .preflight(neonBrain(), remoteProbe())
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(check.pollUnsafe()?._tag, "Success", "the preflight waits");

            // The command in progress still hangs until its limit of 32 minutes.
            hangs = false;
            yield* TestClock.adjust("30 minutes");
            assert.isDefined(reopened.pollUnsafe(), "the saved session is still not open");
            yield* Fiber.join(reopened);
          }),
        ),
    );

  for (const stuck of ["stop", "remove"])
    it.effect(
      `runs the waiting preflight when the ${stuck} command of a failed launch hangs`,
      () => {
        const logs = collectLogs(["Warn"]);
        return Effect.scoped(
          Effect.gen(function* () {
            const cli = agyCli({
              status: 0,
              respond: (line, options) => {
                const mode = ownerMode(line);
                if (mode === stuck) return Option.some(Stream.never);
                return mode === "replace"
                  ? Option.some(ownerOutput(line, options, () => []))
                  : Option.none();
              },
            });
            const { runtime, queued } = yield* runtimeOn(cli);
            const spec = makeAntigravitySpec({ credential: "host-login", remote: true, worker });
            const launch = yield* openSession(runtime, spec).pipe(Effect.flip, Effect.forkScoped);
            yield* Queue.take(queued);
            const check = yield* runtime
              .preflight(neonBrain(), remoteProbe())
              .pipe(Effect.forkScoped);
            yield* Queue.take(queued);

            yield* TestClock.adjust("3 minutes");
            assert.include((yield* Fiber.join(launch)).message, '"initialize" timed out');
            assert.strictEqual((yield* Fiber.join(check))._tag, "HarnessReady");
            const modes = cli.commands.map(({ line }) => ownerMode(line) ?? "probe");
            assert.isBelow(modes.lastIndexOf(stuck), modes.indexOf("probe"));
            assert.include(
              inspect(logs.records, { depth: Infinity }),
              "Failed to kill Antigravity ACP server cleanly",
            );
          }),
        ).pipe(Effect.provide(logs.layer));
      },
    );
});

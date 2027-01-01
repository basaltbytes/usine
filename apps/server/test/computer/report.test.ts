// @module-tag timing
import { NodeServices, NodeWS } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LINK_PATH } from "@usine/api/computer/link";
import { ComputerName } from "@usine/core/computer";
import { MessageCode } from "@usine/core/message";
import { OperationName, PluginName } from "@usine/core/plugin";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { Effect, FileSystem, Layer, Queue, Redacted, Schema, Stream } from "effect";
import { FetchHttpClient, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CheckedAgents, ComputerReport } from "../../src/computer/report.ts";
import { alice } from "../auth/fixture.ts";
import {
  alpha,
  CLI,
  CODEX,
  computer,
  connected,
  laptopId,
  localServer,
  onLaptop,
  serve,
  serveWith,
  text,
  untilState,
} from "./fixture.ts";

const TIMEOUT = 60_000;
const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeWS.layerWebSocketConstructor,
]);
const decodeReport = Schema.decodeEffect(
  ComputerReport.pipe(Schema.toCodecJson, Schema.fromJsonString),
);
const decodeAgents = Schema.decodeEffect(
  CheckedAgents.pipe(Schema.toCodecJson, Schema.fromJsonString),
);

/** Takes the reports in the order that the process writes them. */
const reportsOf = Effect.fn(function* <E>(lines: Stream.Stream<string, E>) {
  const reports = yield* Queue.unbounded<ComputerReport>();
  yield* lines.pipe(
    Stream.mapEffect((line) => decodeReport(line)),
    Stream.runForEach((report) => Queue.offer(reports, report)),
    Effect.forkScoped,
  );
  return { next: Queue.take(reports).pipe(Effect.timeout("30 seconds")) };
});

// Catches a check whose agents contradict themselves, which the app would show and choose from.
it.effect("refuses to report the agents that no computer can have", () =>
  Effect.gen(function* () {
    const agent = {
      harness: "codex",
      found: true,
      version: "0.177.1",
      minimumVersion: "0.160.0",
      meetsMinimum: true,
      signedIn: true,
      signIn: "ChatGPT Plus",
      problem: null,
      models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
      available: true,
      line: "Codex · ChatGPT Plus",
      path: "/usr/bin/codex",
    };
    const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(CheckedAgents));
    const most = yield* decode(Array.from({ length: 8 }, () => agent));
    assert.lengthOf(most, 8);
    yield* Effect.flip(decode(Array.from({ length: 9 }, () => agent)));
    for (const contradiction of [
      { found: false },
      { signIn: null },
      { problem: "Sign in with a plan" },
    ])
      yield* Effect.flip(decode([{ ...agent, ...contradiction }]));
  }),
);

describe("usine computer for the app that starts it", () => {
  it.live(
    "reports its connection, its open turns, and why it ended",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const { client, token } = yield* instance.signIn(alice);
        const started = yield* laptop.start(instance.origin, token, ["--report"]);
        const { next } = yield* reportsOf(started.lines);
        const linked = yield* next;
        assert.deepStrictEqual(linked, {
          _tag: "Connected",
          name: ComputerName.make("Ada's laptop"),
        });
        yield* client.conversation.startConversation({
          payload: { scope: alpha, message: { ...text("What needs me?"), place: onLaptop } },
        });
        const opened = yield* next;
        assert.deepStrictEqual(opened, { _tag: "Turns", open: 1 });
        const closed = yield* next;
        assert.deepStrictEqual(closed, { _tag: "Turns", open: 0 });
        yield* client.computer.removeComputer({ params: { computer: onLaptop.computer } });
        const ended = yield* next;
        assert(ended._tag === "Ended");
        assert.strictEqual(ended.reason, "removed");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "has the name that its member gave it, and doesn't come back once it is removed",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const { client, token } = yield* instance.signIn(alice);
        const params = { computer: onLaptop.computer };
        const first = yield* laptop.start(instance.origin, token);
        yield* connected(client);
        const name = ComputerName.make("Studio");
        yield* client.computer.renameComputer({ params, payload: { name } });
        yield* first.kill;

        const second = yield* laptop.start(instance.origin, token, ["--report"]);
        const linked = yield* (yield* reportsOf(second.lines)).next;
        assert.deepStrictEqual(linked, { _tag: "Connected", name });
        yield* second.kill;

        yield* client.computer.removeComputer({ params });
        const third = yield* laptop.start(instance.origin, token, ["--report"]);
        const ended = yield* (yield* reportsOf(third.lines)).next;
        assert(ended._tag === "Ended");
        assert.strictEqual(ended.reason, "removed");
        assert.include(ended.message, "start usine computer with a new --id");
        const { computers } = yield* client.computer.computers();
        assert.isEmpty(computers);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "reports a refused token, which connecting again can't fix",
    () =>
      Effect.gen(function* () {
        const { server, origin } = yield* localServer;
        yield* server.serve(
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { code: "auth.unauthenticated", message: `Sign in to use ${LINK_PATH}.` },
              { status: 401 },
            ),
          ),
        );
        const laptop = yield* computer;
        const started = yield* laptop.start(origin, Redacted.make("revoked"), ["--report"]);
        const { next } = yield* reportsOf(started.lines);
        const disconnected = yield* next;
        assert.strictEqual(disconnected._tag, "Disconnected");
        const ended = yield* next;
        assert(ended._tag === "Ended");
        assert.strictEqual(ended.reason, "refused");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "reports that the token of a sign-in has less access when a plugin has an operation",
    () =>
      Effect.gen(function* () {
        const plugins = Layer.mock(PluginOperations)({
          loaded: [
            {
              plugin: PluginName.make("sentry"),
              label: "Check again",
              descriptor: {
                name: OperationName.make("sentry.recheck"),
                label: MessageCode.make("sentry.recheck_label"),
                parameters: Schema.Struct({}),
                permission: "admin",
                scope: "instance",
                confirm: false,
              },
            },
          ],
        });
        const instance = yield* serveWith({ plugins });
        const laptop = yield* computer;
        const { token } = yield* instance.signIn(alice);
        const started = yield* laptop.start(instance.origin, token, ["--report"]);
        const { next } = yield* reportsOf(started.lines);
        const disconnected = yield* next;
        assert.strictEqual(disconnected._tag, "Disconnected");
        const ended = yield* next;
        assert(ended._tag === "Ended");
        assert.strictEqual(ended.reason, "refused");
        assert.include(ended.message, "This token has less access than your account");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "ends when the app that started it is gone",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const { token } = yield* instance.signIn(alice);
        const started = yield* laptop.start(instance.origin, token, ["--report"]);
        const { next } = yield* reportsOf(started.lines);
        const linked = yield* next;
        assert.strictEqual(linked._tag, "Connected");
        yield* started.closeInput;
        const [code] = yield* started.ended.pipe(Effect.timeout("30 seconds"));
        assert.strictEqual(code, 0);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "goes on after a pipe that has only the token, when no app started it",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const { client, token } = yield* instance.signIn(alice);
        const started = yield* laptop.start(instance.origin, token);
        yield* started.closeInput;
        const { id } = yield* connected(client);
        yield* client.computer.checkComputer({ params: { computer: id } });
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "checks both agents without an instance, and says which programs they are",
    () =>
      Effect.gen(function* () {
        const laptop = yield* computer;
        const claude = `case "$1" in
  --version) echo "2.1.354 (Claude Code)" ;;
  *) echo '{"loggedIn":false}' ;;
esac`;
        const { code, stdout } = yield* laptop.run(["check"], { claude });
        assert.strictEqual(code, 0);
        const agents = yield* decodeAgents(stdout);
        assert.deepStrictEqual(
          agents
            .map(({ harness, available, line, path }) => [
              String(harness),
              available,
              line,
              path?.split("/").at(-1),
            ])
            .sort(),
          [
            ["claude", false, "Not signed in", "other-claude"],
            ["codex", true, "Codex · ChatGPT Plus", "codex"],
          ],
        );
        const others = yield* laptop.others;
        assert.isEmpty(others, "the check ran only the programs of --claude and --codex");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "refuses a path without a program, before it runs another one",
    () =>
      Effect.gen(function* () {
        const laptop = yield* computer;
        for (const args of [["check"], ["sign-in", "claude"]]) {
          const refused = yield* laptop.run([...args, "--claude", "/missing/claude"]);
          assert.strictEqual(refused.code, 1);
          assert.include(refused.stderr, "/missing/claude isn't a program");
        }
        const { origin } = yield* localServer;
        const started = yield* laptop.start(origin, Redacted.make("token"), [
          "--claude",
          "/missing/claude",
        ]);
        const [code, output] = yield* started.ended;
        assert.strictEqual(code, 1);
        assert.include(output, "/missing/claude isn't a program");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "signs in with the member's binary and display, and fails when the sign-in does",
    () =>
      Effect.gen(function* () {
        const laptop = yield* computer;
        const signedIn = yield* laptop.run(["sign-in", "codex"], {
          codex: 'echo "$1 on $DISPLAY"',
        });
        assert.strictEqual(signedIn.code, 0);
        assert.include(signedIn.stdout, "login on :7");
        const claude = yield* laptop.run(["sign-in", "claude"], { claude: 'echo "$*"' });
        assert.include(claude.stdout, "auth login");
        const failed = yield* laptop.run(["sign-in", "codex"], { codex: "exit 3" });
        assert.strictEqual(failed.code, 1);
        assert.include(failed.stderr, "Can't sign in to codex: codex exited with code 3");
        const others = yield* laptop.others;
        assert.isEmpty(others, "each sign-in ran the program that the member set");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  // Catches an agent that Settings shows as ready and the instance as missing until a restart.
  it.live(
    "runs an agent that the member installed in a new folder of their PATH after a check",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-installs-" });
        // A login shell whose profile sets PATH from a file, as an installer changes `.zshrc`.
        const shell = `${home}/shell`;
        // The machine of the test can have a Codex in its own folders.
        const programs = `${home}/programs`;
        yield* fs.makeDirectory(programs);
        yield* fs.symlink("/usr/bin/printenv", `${programs}/printenv`);
        yield* fs.writeFileString(`${home}/path`, programs);
        yield* fs.writeFileString(
          shell,
          `#!/bin/sh\nread -r PATH < "${home}/path"\nexport PATH\nexec /bin/sh -c "$4"\n`,
        );
        yield* fs.chmod(shell, 0o755);
        const usine = (args: ReadonlyArray<string>, stdin: Stream.Stream<Uint8Array>) =>
          spawner.spawn(
            ChildProcess.make(
              process.execPath,
              ["--experimental-strip-types", "--no-warnings", CLI, "computer", ...args],
              {
                cwd: home,
                env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: shell },
                extendEnv: false,
                stdin,
                stderr: "ignore",
              },
            ),
          );
        const instance = yield* serve;
        const { client, token } = yield* instance.signIn(alice);
        const link = yield* usine(
          [instance.origin, "--id", laptopId, "--name", "Laptop"],
          Stream.make(new TextEncoder().encode(`${Redacted.value(token)}\n`)),
        );
        yield* link.stdout.pipe(Stream.runDrain, Effect.forkScoped);
        const lineOf = (
          harnesses: ReadonlyArray<{ readonly harness: string; readonly line: string }>,
        ) => harnesses.find(({ harness }) => harness === "codex")?.line;
        const before = yield* connected(client);
        assert.strictEqual(lineOf(before.harnesses), "Not installed");

        yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
        const codex = `${home}/.local/bin/codex`;
        yield* fs.writeFileString(codex, `#!/bin/sh\nexec "${process.execPath}" "${CODEX}" "$@"\n`);
        yield* fs.chmod(codex, 0o755);
        yield* fs.writeFileString(`${home}/path`, `${home}/.local/bin:${programs}`);

        const check = yield* usine(["check"], Stream.empty);
        const printed = yield* check.stdout.pipe(Stream.decodeText(), Stream.mkString);
        const settings = yield* decodeAgents(printed);
        assert.strictEqual(lineOf(settings), "Codex · ChatGPT Plus");
        const after = yield* client.computer.checkComputer({ params: { computer: laptopId } });
        assert.strictEqual(lineOf(after.harnesses), lineOf(settings));

        const { conversation } = yield* client.conversation.startConversation({
          payload: { scope: alpha, message: { ...text("What needs me?"), place: onLaptop } },
        });
        yield* untilState(client, conversation.id, "Succeeded");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});

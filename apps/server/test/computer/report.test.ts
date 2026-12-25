// @module-tag timing
import { NodeServices, NodeWS } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LINK_PATH } from "@usine/api/computer/link";
import { ComputerName, HarnessReports } from "@usine/core/computer";
import { Effect, Queue, Redacted, Schema, Stream } from "effect";
import { FetchHttpClient, HttpServerResponse } from "effect/http";
import { ComputerReport } from "../../src/computer/report.ts";
import { alice } from "../auth/fixture.ts";
import { alpha, computer, localServer, onLaptop, serve, text } from "./fixture.ts";

const TIMEOUT = 60_000;
const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeWS.layerWebSocketConstructor,
]);
const decodeReport = Schema.decodeEffect(
  ComputerReport.pipe(Schema.toCodecJson, Schema.fromJsonString),
);
const decodeHarnesses = Schema.decodeEffect(
  HarnessReports.pipe(Schema.toCodecJson, Schema.fromJsonString),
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
        const connected = yield* next;
        assert.deepStrictEqual(connected, {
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
    "ends when the app that started it is gone",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const { token } = yield* instance.signIn(alice);
        const started = yield* laptop.start(instance.origin, token, ["--report"]);
        const { next } = yield* reportsOf(started.lines);
        const connected = yield* next;
        assert.strictEqual(connected._tag, "Connected");
        yield* started.closeInput;
        const [code] = yield* started.ended.pipe(Effect.timeout("30 seconds"));
        assert.strictEqual(code, 0);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "checks the agents without an instance",
    () =>
      Effect.gen(function* () {
        const laptop = yield* computer;
        const { code, stdout } = yield* laptop.run(["check"]);
        assert.strictEqual(code, 0);
        const reports = yield* decodeHarnesses(stdout);
        const codex = reports.find(({ harness }) => harness === "codex");
        assert.isTrue(codex?.signedIn);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "signs in with the member's binary and display, and fails when the sign-in does",
    () =>
      Effect.gen(function* () {
        const laptop = yield* computer;
        const signedIn = yield* laptop.run(["sign-in", "codex"], 'echo "$1 on $DISPLAY"');
        assert.strictEqual(signedIn.code, 0);
        assert.include(signedIn.stdout, "login on :7");
        const failed = yield* laptop.run(["sign-in", "codex"], "exit 3");
        assert.strictEqual(failed.code, 1);
        assert.include(failed.stderr, "Can't sign in to codex: codex exited with code 3");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});

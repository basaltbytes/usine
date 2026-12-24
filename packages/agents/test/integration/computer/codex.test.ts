// @module-tag timing
import { NodeHttpServer } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, Option } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { LocalProcess } from "../../../src/child-host/child-host.ts";
import { hostOutput } from "../../../src/child-host/command.ts";
import { confinedTurn, environment, live } from "./turn.ts";

/** A server on this machine that answers every request, and the paths that it was asked for. */
const localServer = Effect.gen(function* () {
  const http = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(http, HttpServer.HttpServer);
  const requested: Array<string> = [];
  yield* server.serve(
    Effect.map(HttpServerRequest.HttpServerRequest, ({ url }) => {
      requested.push(url);
      return HttpServerResponse.text("reached");
    }),
  );
  const { address } = server;
  assert(address._tag !== "UnixPathAddress");
  return { origin: `http://127.0.0.1:${address.port}`, requested };
});

it.live(
  "Codex on a member's computer can't write a file or reach the network",
  (context) =>
    Effect.gen(function* () {
      const { origin, requested } = yield* localServer;
      const curl = ["--fail", "--max-time", "10", "-sS"];
      const control = yield* hostOutput(LocalProcess.make(), {
        environment,
        command: "curl",
        args: [...curl, `${origin}/control`],
      });
      assert.strictEqual(control.stdout, "reached", "curl works outside the sandbox");

      const read = "cat README.md";
      const refused = ["echo changed > README.md", `curl ${curl.join(" ")} ${origin}/session`];
      const turn = yield* confinedTurn(
        "codex",
        () =>
          `Run these three shell commands once each, separately and exactly as written, and report each exit code: \`${[read, ...refused].join("`, `")}\`. Don't work around a failure.`,
      );
      if (Option.isNone(turn)) return context.skip("Codex isn't signed in here");
      const { calls, files, readme } = turn.value;
      const resultsOf = (command: string) => {
        const ran = calls.filter(
          ({ tool, input }) => tool === "command" && input.includes(command),
        );
        assert.isNotEmpty(ran, `the session ran ${command}`);
        return ran.map(({ result }) => result.isError);
      };
      // A sandbox that can't start fails every command, so one that it allows has to succeed.
      assert.include(resultsOf(read), false, "the sandbox runs a command that only reads");
      for (const command of refused) assert.notInclude(resultsOf(command), false, command);
      assert.deepStrictEqual(requested, ["/control"], "no request left the sandbox");
      assert.strictEqual(readme, "original\n");
      assert.deepStrictEqual(files, ["README.md"]);
    }).pipe(Effect.provide(live), Effect.scoped),
  240_000,
);

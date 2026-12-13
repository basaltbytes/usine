// @module-tag timing
// The Node server adapter requires native HTTP server and connection types.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer, type IncomingHttpHeaders } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { StreamName } from "@usine/core/plugin";
import { HostPattern, PluginHttp } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { Deferred, Effect, Exit, Layer, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { externalHttpClientLayer } from "../../src/http-client.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { instanceWith, supervisedRuntime, testPlugin, testSource } from "./support.ts";

/** Starts a server on `host` that records each request's headers and answers with `answer`. */
const recordingServer = (
  host: string,
  answer: (path: string) => { readonly status: number; readonly location?: string },
) =>
  Effect.gen(function* () {
    const received: Array<IncomingHttpHeaders> = [];
    const server = yield* NodeHttpServer.make(
      () =>
        createServer((request, response) => {
          received.push(request.headers);
          const { status, location } = answer(request.url ?? "/");
          response.writeHead(status, location === undefined ? {} : { location });
          response.end();
        }),
      { host, port: 0 },
    );
    assert(server.address._tag !== "UnixPathAddress");
    return { received, port: server.address.port };
  });

/**
 * A plugin named `name` whose egress is `host`, by default `localhost`, and whose source sends a
 * GET of each of `urls` with an `x-key` header through `PluginHttp`, then completes `done` with
 * each request's exit.
 */
const probingPlugin = (
  urls: ReadonlyArray<string>,
  done: Deferred.Deferred<ReadonlyArray<Exit.Exit<number, string>>>,
  name = "prober",
  host = "localhost",
) =>
  testPlugin(name, {
    egress: [HostPattern.make(host)],
    layer: Layer.effect(
      Sources,
      Effect.gen(function* () {
        const http = yield* PluginHttp;
        const probe = Effect.forEach(urls, (url) =>
          http
            .execute(
              HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("x-key", "secret")),
            )
            .pipe(
              Effect.mapBoth({
                onSuccess: ({ status }) => status,
                onFailure: ({ message }) => message,
              }),
              Effect.exit,
            ),
        );
        return {
          source: Option.some(
            testSource([StreamName.make(`${name}.ping`)], () =>
              probe.pipe(
                Effect.flatMap((exits) => Deferred.succeed(done, exits)),
                Effect.andThen(Effect.never),
              ),
            ),
          ),
        };
      }),
    ),
  });

describe("PluginHttp as the supervisor builds it", () => {
  it.live("refuses a host outside egress, and a redirect to one before the headers leave", () =>
    Effect.gen(function* () {
      const outside = yield* recordingServer("127.0.0.1", () => ({ status: 200 }));
      const stolen = `http://127.0.0.1:${outside.port}/steal`;
      const inside = yield* recordingServer("localhost", (path) =>
        path === "/redirect" ? { status: 302, location: stolen } : { status: 204 },
      );
      const done = yield* Deferred.make<ReadonlyArray<Exit.Exit<number, string>>>();
      const plugin = probingPlugin(
        [
          `http://localhost:${inside.port}/ping`,
          stolen,
          `http://localhost:${inside.port}/redirect`,
        ],
        done,
      );
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance, [], externalHttpClientLayer);
      const [allowed, direct, redirected] = yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        return yield* Deferred.await(done);
      }).pipe(Effect.provide(layer));
      assert.deepStrictEqual(allowed, Exit.succeed(204));
      const refusal = "127.0.0.1 isn't in the plugin's egress";
      assert(direct !== undefined && Exit.isFailure(direct));
      assert.include(String(Exit.findErrorOption(direct).pipe(Option.getOrUndefined)), refusal);
      assert(redirected !== undefined && Exit.isFailure(redirected));
      assert.include(String(Exit.findErrorOption(redirected).pipe(Option.getOrUndefined)), refusal);
      assert.deepStrictEqual(
        inside.received.map((headers) => headers["x-key"]),
        ["secret", "secret"],
      );
      assert.deepStrictEqual(outside.received, []);
    }).pipe(Effect.scoped),
  );

  it.live("refuses a plugin the host that only another plugin's egress lists", () =>
    Effect.gen(function* () {
      const server = yield* recordingServer("127.0.0.1", () => ({ status: 204 }));
      const url = `http://127.0.0.1:${server.port}/ping`;
      const proberDone = yield* Deferred.make<ReadonlyArray<Exit.Exit<number, string>>>();
      const neighbourDone = yield* Deferred.make<ReadonlyArray<Exit.Exit<number, string>>>();
      const prober = probingPlugin([url], proberDone);
      const neighbour = probingPlugin([url], neighbourDone, "neighbour", "127.0.0.1");
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime(
        [prober, neighbour],
        instance,
        [],
        externalHttpClientLayer,
      );
      const [[refused], [allowed]] = yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        return yield* Effect.all([Deferred.await(proberDone), Deferred.await(neighbourDone)]);
      }).pipe(Effect.provide(layer));
      assert(refused !== undefined && Exit.isFailure(refused));
      assert.include(
        String(Exit.findErrorOption(refused).pipe(Option.getOrUndefined)),
        "127.0.0.1 isn't in the plugin's egress",
      );
      assert.deepStrictEqual(allowed, Exit.succeed(204));
      assert.strictEqual(server.received.length, 1);
    }).pipe(Effect.scoped),
  );
});

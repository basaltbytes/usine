// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The helper's curl needs a real HTTP server around the Web handler.
import { createServer } from "node:http";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { authFixture, localSecret } from "../auth/fixture.ts";

it.live.each(["legacy", "current"])("supports %s upgrade health checks", (generation) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const read = (file: string) =>
      path
        .fromFileUrl(new URL(file, import.meta.url))
        .pipe(Effect.flatMap((name) => fileSystem.readFileString(name)));
    const helper = yield* read("../../src/upgrade/helper.sh");
    const functions =
      generation === "legacy"
        ? yield* read("./legacy-health.sh")
        : helper.slice(0, helper.indexOf("# The lock"));
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-upgrade-auth-" });
    const folder = path.join(root, "upgrade");
    yield* fileSystem.makeDirectory(folder);
    const services = yield* authFixture();
    const started = yield* services.authentication.startWeb(false, Option.none());
    const session = yield* services.authentication.finishWeb(Redacted.value(started.state), "fake");
    const { guard } = authenticatedRoutes(services);
    const versions = ["2.0.0", "1.0.0"];
    const app = HttpRouter.toWebHandler(
      HttpRouter.add(
        "GET",
        "/api/version",
        Effect.sync(() => HttpServerResponse.jsonUnsafe(versions.shift())),
      ).pipe(
        Layer.merge(HttpRouter.add("GET", "/api/ready", HttpServerResponse.json({ ok: true }))),
        Layer.provide(guard.layer),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const statuses: Array<number> = [];
    const authorizations: Array<string | undefined> = [];
    // @effect-diagnostics-next-line asyncFunction:off -- The native HTTP test adapter forwards a Promise-based Web handler.
    const server = createServer(async (request, response) => {
      authorizations.push(request.headers.authorization);
      const result = await app.handler(
        new Request(`http://localhost${request.url}`, {
          headers: { authorization: request.headers.authorization ?? "" },
        }),
      );
      statuses.push(result.status);
      response.writeHead(result.status).end(await result.text());
    });
    yield* Effect.callback<void>((resume) => {
      const resolve = (value: void) => resume(Effect.succeed(value));
      server.listen(0, "127.0.0.1", resolve);
    });
    yield* Effect.addFinalizer(() =>
      Effect.callback<void>((resume) => {
        const resolve = (value: void) => resume(Effect.succeed(value));
        const reject = (error: Error) => resume(Effect.die(error));
        server.close((error) => (error !== undefined ? reject(error) : resolve()));
      }),
    );
    const { port } = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Finite }))(
      server.address(),
    );
    const script = path.join(folder, "health.sh");
    yield* fileSystem.writeFileString(
      script,
      `${functions}
set -eu
systemctl() { echo failed; }
folder=$1
port=$2
unit=usine.service
printf '%s' '${localSecret}' > "$folder/../admin-token"
healthy 2.0.0 ready
printf '%s' '${Redacted.value(session.secret)}' > "$folder/../admin-token"
healthy 1.0.0 version
`,
    );
    const output = yield* spawner.string(
      ChildProcess.make("bash", [script, folder, String(port)]),
      { includeStderr: true },
    );
    assert.deepEqual(statuses, generation === "legacy" ? [200, 200] : [200, 200, 200]);
    assert.deepEqual(
      authorizations,
      generation === "legacy"
        ? [undefined, undefined]
        : [`Bearer ${localSecret}`, undefined, `Bearer ${Redacted.value(session.secret)}`],
    );
    assert.notInclude(output, localSecret);
    assert.notInclude(output, Redacted.value(session.secret));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

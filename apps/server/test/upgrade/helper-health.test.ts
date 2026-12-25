// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
// The test fixture runs the helper's shell functions as a native subprocess.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
// The synchronous fixture filesystem has no Effect FileSystem equivalent.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
// The Node server adapter requires native HTTP server and connection types.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { promisify } from "node:util";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { authFixture, localSecret } from "../auth/fixture.ts";

const helper = readFileSync(new URL("../../src/upgrade/helper.sh", import.meta.url), "utf8");

it.live.each(["legacy", "current"])("supports %s upgrade health checks", (generation) =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "usine-upgrade-auth-"));
    const folder = join(root, "upgrade");
    mkdirSync(folder);
    try {
      yield* Effect.gen(function* () {
        const services = yield* authFixture();
        const started = yield* services.authentication.startWeb(false, Option.none());
        const session = yield* services.authentication.finishWeb(
          Redacted.value(started.state),
          "fake",
        );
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
        // The native HTTP test adapter forwards a Promise-based Web handler.
        // @effect-diagnostics-next-line asyncFunction:off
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
        const script = join(folder, "health.sh");
        writeFileSync(
          script,
          `${generation === "legacy" ? readFileSync(new URL("./legacy-health.sh", import.meta.url), "utf8") : helper.slice(0, helper.indexOf("# The lock"))}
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
        const output = yield* Effect.promise(() =>
          promisify(execFile)("bash", [script, folder, String(port)]),
        );
        assert.deepEqual(statuses, generation === "legacy" ? [200, 200] : [200, 200, 200]);
        assert.deepEqual(
          authorizations,
          generation === "legacy"
            ? [undefined, undefined]
            : [`Bearer ${localSecret}`, undefined, `Bearer ${Redacted.value(session.secret)}`],
        );
        assert.notInclude(output.stdout + output.stderr, localSecret);
        assert.notInclude(output.stdout + output.stderr, Redacted.value(session.secret));
      }).pipe(Effect.scoped);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }),
);

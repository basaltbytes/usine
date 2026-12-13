// @module-tag git
// @module-tag timing
import { NodeFileSystem } from "@effect/platform-node";
// The Node process boundary uses native process handles and synchronous subprocess operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join, dirname, basename } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Option, Redacted, FileSystem } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { AttachRequest, GatewayAdminApi } from "../../src/admin/api.ts";
import { AnonymousCredential } from "../../src/attachment/attachment.ts";
import { GatewayAddresses, gatewayLayer, type Listener } from "../../src/node/node.ts";
import { ADMIN_TOKEN_VALUE, NO_PROVIDERS, WORKER, settingsLayer } from "../fixtures.ts";
import { tlsThroughTunnel } from "../tunnel.ts";

// These tests access github.com and registry.npmjs.org anonymously, so CI needs no secret.
// They're skipped on machines without a direct internet route, such as a Worker behind a Gateway (#273).
const directEgress = await Effect.runPromise(
  Effect.callback<boolean>((resume) => {
    const resolve = (value: boolean) => resume(Effect.succeed(value));
    const socket = connect({ host: "api.github.com", port: 443 });
    socket.setTimeout(3_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  }),
);

const PUBLIC_REPOSITORY = RepositoryName.make("octocat/Hello-World");
const LOOPBACK = { host: "127.0.0.1", port: 0 };

const gateway = gatewayLayer({ proxy: LOOPBACK, egress: LOOPBACK, admin: LOOPBACK }).pipe(
  Layer.provide(settingsLayer(NO_PROVIDERS)),
  Layer.provideMerge(FetchHttpClient.layer),
);

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (command: string, args: ReadonlyArray<string>, env: Record<string, string>) =>
  Effect.callback<Ran>((resume) => {
    execFile(command, args, { env, timeout: 60_000 }, (error, stdout, stderr) =>
      resume(
        Effect.succeed({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr }),
      ),
    );
  });

const installed = (command: string) =>
  // The SDK test deliberately changes the host environment to verify tool isolation.
  // @effect-diagnostics-next-line processEnv:off
  ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", ...(process.env.PATH ?? "").split(":")].some(
    (directory) => existsSync(join(directory, command)),
  );

const scratch = Effect.acquireRelease(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.makeTempDirectory({
      directory: dirname(join(tmpdir(), "usine-gw-")),
      prefix: basename(join(tmpdir(), "usine-gw-")),
    }),
  ),
  (directory) =>
    Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
      fileSystem.remove(directory, { recursive: true, force: true }),
    ).pipe(Effect.orDie),
);

/** Attaches the public repository anonymously for the test Worker and returns its caller token. */
const attachPublicRepository = Effect.gen(function* () {
  const { admin } = yield* GatewayAddresses;
  const client = yield* HttpApiClient.make(GatewayAdminApi, {
    baseUrl: `http://${admin.host}:${admin.port}`,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(ADMIN_TOKEN_VALUE)),
  });
  const currentNow = yield* DateTime.now;
  const attached = yield* client.attachments.attach({
    payload: AttachRequest.make({
      worker: WORKER,
      repository: PUBLIC_REPOSITORY,
      credential: AnonymousCredential.make(),
      expiresAt: DateTime.add(currentNow, { minutes: 10 }),
    }),
  });
  return Redacted.value(attached.callerToken);
});

/** Returns a Worker child's environment, without this machine's git or gh configuration. */
const workerEnvironment = (home: string) => ({
  // The SDK test deliberately changes the host environment to verify tool isolation.
  // @effect-diagnostics-next-line processEnv:off
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PROMPT_DISABLED: "1",
});

/** Forwards a Unix socket to the Gateway proxy, like `systemd-socket-proxyd` on a Worker. */
const socketForwarder = (path: string, proxy: Listener) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer((client) => {
        const upstream = connect(proxy.port, proxy.host);
        client.pipe(upstream);
        upstream.pipe(client);
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
      });
      server.listen(path, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
  );

describe.skipIf(!directEgress)("the gateway against GitHub", () => {
  it.live(
    "git clones a public repository through git.<domain>, and only the attached one",
    () =>
      Effect.gen(function* () {
        const { proxy } = yield* GatewayAddresses;
        const caller = yield* attachPublicRepository;
        const directory = yield* scratch;
        const git = (url: string, into: string) =>
          run(
            "git",
            [
              "-c",
              `http.proxy=http://${proxy.host}:${proxy.port}`,
              "-c",
              `http.extraHeader=X-Usine-Gateway-Token: ${caller}`,
              "clone",
              "--quiet",
              url,
              join(directory, into),
            ],
            workerEnvironment(directory),
          );
        const cloned = yield* git("http://git.gw.test/octocat/Hello-World.git", "hello");
        assert.strictEqual(cloned.code, 0, cloned.stderr);
        assert.isTrue(existsSync(join(directory, "hello", "README")));
        const refused = yield* git("http://git.gw.test/octocat/Spoon-Knife.git", "spoon");
        assert.notStrictEqual(refused.code, 0);
        assert.include(refused.stderr, "403");
      }).pipe(Effect.provide(Layer.provideMerge(gateway, NodeFileSystem.layer))),
    90_000,
  );

  it.live.skipIf(!installed("gh"))(
    "gh api reaches the GitHub API through its http_unix_socket, as on a Worker",
    () =>
      Effect.gen(function* () {
        const { proxy } = yield* GatewayAddresses;
        const caller = yield* attachPublicRepository;
        const directory = yield* scratch;
        const socket = join(directory, "gh.sock");
        yield* socketForwarder(socket, proxy);
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            join(directory, "config.yml"),
            `http_unix_socket: ${socket}\n`,
          ),
        );
        const answered = yield* run("gh", ["api", "rate_limit", "--jq", ".resources.core.limit"], {
          ...workerEnvironment(directory),
          GH_CONFIG_DIR: directory,
          GH_HOST: "git.gw.test",
          GH_ENTERPRISE_TOKEN: caller,
        });
        assert.strictEqual(answered.code, 0, answered.stderr);
        assert.match(answered.stdout.trim(), /^\d+$/u);
      }).pipe(Effect.provide(Layer.provideMerge(gateway, NodeFileSystem.layer))),
    90_000,
  );

  it.live(
    "the forward proxy tunnels TLS to an allowlisted registry when the ClientHello names it",
    () =>
      Effect.gen(function* () {
        const { egress } = yield* GatewayAddresses;
        const tunnelResponse = yield* tlsThroughTunnel(
          egress,
          "registry.npmjs.org:443",
          Option.some("registry.npmjs.org"),
        );
        assert.strictEqual(tunnelResponse, "connected");
      }).pipe(Effect.provide(gateway)),
    90_000,
  );
});

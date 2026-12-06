import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { BillingPools } from "@usine/core/agent/pool";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { ConfigurationStore } from "@usine/config/configuration";
import { AppCredentials, AppId, GitHubCredentials, PrivateKey } from "@usine/github/github-app";
import { Cause, Config, Effect, Exit, FileSystem, Layer, Path, Redacted, Stream } from "effect";
import { EnvHttpProxyAgent, type Dispatcher, getGlobalDispatcher } from "undici";
import { expectTypeOf, vi } from "vitest";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OutputRetention } from "../src/output-retention.ts";
import { runtimeLayer } from "../src/runtime.ts";

const STOP = "the runtime stops at its first read of the instance";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = Layer.succeed(
  GitHubCredentials,
  AppCredentials.make({
    appId: AppId.make(4242),
    privateKey: Redacted.make(
      PrivateKey.make(privateKey.export({ type: "pkcs1", format: "pem" }).toString()),
    ),
  }),
);

it.live("installs the HTTP dispatcher before it reads the instance for the parent's models", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-runtime-" });
    const agentDirectory = path.join(directory, "pi");
    yield* fileSystem.makeDirectory(agentDirectory);
    yield* fileSystem.writeFileString(
      path.join(agentDirectory, "settings.json"),
      jsonKey({ httpProxy: "http://127.0.0.1:9" }),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDirectory);
    vi.stubEnv("HTTP_PROXY", undefined);
    vi.stubEnv("HTTPS_PROXY", undefined);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    const initialDispatcher = getGlobalDispatcher();
    // The parent's models need the instance snapshot, so they never load here.
    const dispatchersAtRead: Array<Dispatcher> = [];
    const instance = CurrentInstance.of({
      get: Effect.suspend(() => {
        dispatchersAtRead.push(getGlobalDispatcher());
        return Effect.die(STOP);
      }),
      changes: Stream.die(STOP),
      reload: Effect.die(STOP),
      writes: Effect.die(STOP),
      commit: () => Effect.die(STOP),
      registerWorkers: () => Effect.die(STOP),
    });

    const exit = yield* Layer.build(
      runtimeLayer(
        InstanceDirectory.make(directory),
        InstanceId.make("6f0d2a8e-3b9c-4f1e-9a7d-2c5b8e1f4a3d"),
      ).pipe(
        Layer.provide(credentials),
        Layer.provide(Layer.succeed(CurrentInstance, instance)),
        Layer.provide(Layer.succeed(BillingPools)([])),
        Layer.provide(
          Layer.succeed(ConfigurationStore)({
            read: Effect.die(STOP),
            list: () => Effect.die(STOP),
            revision: () => Effect.die(STOP),
            commit: () => Effect.die(STOP),
            changes: () => Stream.die(STOP),
          }),
        ),
      ),
    ).pipe(Effect.scoped, Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) assert.deepStrictEqual(Cause.squash(exit.cause), STOP);
    assert.isAbove(dispatchersAtRead.length, 0);
    const dispatcher = getGlobalDispatcher();
    assert.notStrictEqual(dispatcher, initialDispatcher);
    assert.instanceOf(dispatcher, EnvHttpProxyAgent);
    for (const atRead of dispatchersAtRead) assert.strictEqual(atRead, dispatcher);
    // Pi's global `httpProxy` setting is the proxy default.
    const httpsProxy = yield* Config.String("HTTPS_PROXY");
    assert.strictEqual(httpsProxy, "http://127.0.0.1:9");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it("includes the output retention job in the runtime", () => {
  expectTypeOf<OutputRetention>().toExtend<Layer.Success<ReturnType<typeof runtimeLayer>>>();
});

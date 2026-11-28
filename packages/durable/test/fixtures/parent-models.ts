// SDK hooks require Promise callbacks.
// @effect-diagnostics asyncFunction:off
import { strict as assert } from "node:assert";
// The standalone SDK fixture writes its bootstrap files synchronously before opening the harness.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { jsonKey } from "@usine/core/json-key";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, Option } from "effect";
import { ModelId } from "@usine/core/agent/brain";
import { getGlobalDispatcher } from "undici";
import { resolveParent } from "../../src/parent.ts";
import { gatewayModelAccess } from "../../src/gateway.ts";
import { DurableHarness } from "../../src/harness.ts";
import { loadParentModels, harnessLayer } from "../../src/live.ts";

assert(process.argv[2]);
const directory = InstanceDirectory.make(process.argv[2]);
const scenario = process.argv[3];
const initialDispatcher = getGlobalDispatcher();
const initialFetch = globalThis.fetch;

mkdirSync(join(directory, "pi"));
writeFileSync(join(directory, "pi/settings.json"), jsonKey({ httpProxy: "http://127.0.0.1:9" }));

const access =
  scenario === "gateway"
    ? await Effect.runPromise(
        gatewayModelAccess({
          credential: () => Effect.succeedSome("subscription"),
          request: () => Effect.die("model requests are not used by this fixture"),
        }),
      )
    : undefined;

if (scenario === "unknown-parent") {
  await assert.rejects(
    Effect.runPromise(
      Effect.gen(function* () {
        const parents = yield* loadParentModels(directory);
        yield* resolveParent(parents, {
          parentModel: Option.some(ModelId.make("missing/parent-model")),
          parentEffort: "high",
        });
      }),
    ),
    /Pi has no model "missing\/parent-model"/u,
  );
  assert.strictEqual(existsSync(join(directory, ".usine/durable.sqlite")), false);
}
await Effect.runPromise(
  Effect.gen(function* () {
    const harness = yield* DurableHarness;
    if (access !== undefined) {
      assert.strictEqual(harness.models, access.models);
      const resolved = yield* resolveParent(
        harness,
        {
          parentModel: Option.some(ModelId.make("openai-codex/gpt-5.6-sol")),
          parentEffort: "high",
        },
        Option.none(),
      );
      assert.strictEqual(resolved.pool, "chatgptPlan");
    }
    yield* harness.use("check the HTTP dispatcher", async () => {
      // The orchestrator installs the dispatcher at startup; the parent's models don't.
      assert.strictEqual(getGlobalDispatcher(), initialDispatcher);
    });
  }).pipe(Effect.provide(harnessLayer(directory, access)), Effect.scoped),
);
assert.strictEqual(getGlobalDispatcher(), initialDispatcher);
assert.strictEqual(globalThis.fetch, initialFetch);
// This fixture checks that loading the parent's models leaves the process environment alone.
// @effect-diagnostics-next-line processEnv:off
assert.strictEqual(process.env.HTTP_PROXY, undefined);

import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/api/messages";
import { StreamCatalog } from "@usine/config/stream";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, OperationName, StreamName } from "@usine/core/plugin";
import { SecretId } from "@usine/plugin/host";
import type { OperationDescriptor } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import { HostServices, hostService } from "../../src/plugins/host/services.ts";
import { type AnyPlugin, PluginRegistry } from "../../src/plugins/registry.ts";
import { bundledPluginRegistry } from "../../src/runtime.ts";
import { pingStream, testPlugin, unreachableMessage } from "./support.ts";

class Echo extends Context.Service<Echo, { readonly echo: string }>()(
  "@usine/orchestrator/test/plugins/registry.test/Echo",
) {}

const load = (plugins: ReadonlyArray<AnyPlugin>) =>
  Effect.gen(function* () {
    const registry = yield* PluginRegistry;
    const catalog = yield* StreamCatalog;
    return { registry, catalog };
  }).pipe(
    Effect.provide(
      PluginRegistry.layer(plugins).pipe(
        Layer.provide(HostServices.layer([hostService("echo", Echo, { echo: "hi" })])),
      ),
    ),
  );

const refusal = (plugins: ReadonlyArray<AnyPlugin>) =>
  Effect.flip(load(plugins)).pipe(Effect.map(({ plugin, message }) => ({ plugin, message })));

describe("PluginRegistry", () => {
  it.effect("builds the catalog of every plugin's streams", () =>
    Effect.gen(function* () {
      const { registry, catalog } = yield* load([testPlugin("alpha"), testPlugin("beta")]);
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["alpha.ping", "beta.ping"],
      );
      assert.strictEqual(
        Option.getOrUndefined(registry.owner(StreamName.make("beta.ping")))?.name,
        "beta",
      );
    }),
  );

  it.effect("refuses two plugins with the same name", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([testPlugin("alpha"), testPlugin("alpha")]);
      assert.deepStrictEqual(refused, { plugin: "alpha", message: "Two plugins are named alpha" });
    }),
  );

  it.effect("refuses a plugin named usine, or another namespace of the core's codes", () =>
    Effect.gen(function* () {
      for (const name of ["usine", "run"]) {
        const refused = yield* refusal([testPlugin(name)]);
        assert.strictEqual(refused.plugin, name);
        assert.match(refused.message, /is reserved for the core/u);
      }
    }),
  );

  it.effect("refuses a plugin that lists a host service the server doesn't provide", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          uses: [HostServiceName.make("echo"), HostServiceName.make("pager")],
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "alpha lists the host service pager in uses, which the server doesn't provide",
      );
    }),
  );

  it.effect(
    "refuses a catalog entry whose template names a value outside its data, and builds no layer",
    () =>
      Effect.gen(function* () {
        const built = yield* Ref.make(false);
        const layer = Layer.effect(
          Sources,
          Ref.set(built, true).pipe(Effect.as({ source: Option.none() })),
        );
        const refused = yield* refusal([
          testPlugin("alpha", {
            messages: [
              {
                code: MessageCode.make("alpha.unreachable"),
                data: Schema.Struct({ host: Schema.String }),
                title: Option.some(MessageTemplate.make("{host} is unreachable")),
                template: MessageTemplate.make("usine couldn't reach {host} on {port}."),
              },
            ],
            layer,
          }),
        ]);
        assert.match(refused.message, /names `port`, which its data doesn't declare/u);
        const wasBuilt = yield* Ref.get(built);
        assert.isFalse(wasBuilt);
      }),
  );

  it.effect("refuses a contributed name outside the plugin's own", () =>
    Effect.gen(function* () {
      const stream = yield* refusal([testPlugin("alpha", { streams: [pingStream("beta.ping")] })]);
      assert.strictEqual(stream.message, "The stream beta.ping of alpha doesn't start with alpha.");
      const code = yield* refusal([
        testPlugin("alpha", {
          messages: [{ ...(testPlugin("beta").messages[0] ?? assert.fail("no entry")) }],
        }),
      ]);
      assert.strictEqual(
        code.message,
        "The message code beta.unreachable of alpha doesn't start with alpha.",
      );
    }),
  );

  it.effect("refuses two catalog entries with the same code", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          messages: [
            unreachableMessage("alpha.unreachable"),
            unreachableMessage("alpha.unreachable"),
          ],
        }),
      ]);
      assert.deepStrictEqual(refused, {
        plugin: "alpha",
        message: "Two catalog entries of alpha have the code alpha.unreachable",
      });
    }),
  );

  it.effect("lets only the schedule plugin take the bare schedule stream", () =>
    Effect.gen(function* () {
      const { catalog } = yield* load([
        testPlugin("schedule", { streams: [pingStream("schedule")] }),
      ]);
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["schedule"],
      );
      const refused = yield* refusal([testPlugin("alpha", { streams: [pingStream("schedule")] })]);
      assert.strictEqual(refused.message, "The stream schedule of alpha doesn't start with alpha.");
    }),
  );

  it.effect("refuses a descriptor that two plugins declare", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("schedule", { streams: [pingStream("schedule")] }),
        testPlugin("schedule-copy", {
          streams: [pingStream("schedule-copy.ping"), pingStream("schedule-copy.ping")],
        }),
      ]);
      assert.match(refused.message, /two descriptors declare it/u);
    }),
  );

  it.effect("refuses check without pullRequest, and settings that take a core trigger key", () =>
    Effect.gen(function* () {
      const check = yield* refusal([
        testPlugin("alpha", { streams: [{ ...pingStream("alpha.ping"), loopKeys: ["check"] }] }),
      ]);
      assert.match(check.message, /lists the loop key check/u);
      const settings = yield* refusal([
        testPlugin("alpha", {
          streams: [
            { ...pingStream("alpha.ping"), settings: Schema.Struct({ if: Schema.String }) },
          ],
        }),
      ]);
      assert.strictEqual(
        settings.message,
        "The settings of alpha.ping declare if, which the core's trigger keys take",
      );
    }),
  );

  it.effect("refuses a manifest that doesn't encode", () =>
    Effect.gen(function* () {
      const withFunction = Object.assign(pingStream("alpha.ping"), { describe: () => "ping" });
      const refused = yield* refusal([testPlugin("alpha", { streams: [withFunction] })]);
      assert.strictEqual(refused.plugin, "alpha");
      assert.match(refused.message, /describe/u);
    }),
  );
});

/** An operation of a test plugin, labelled by `label`. */
const operation = (
  name: string,
  label = "alpha.unreachable",
  scope: "instance" | "repository" | "target" = "instance",
): OperationDescriptor => ({
  name: OperationName.make(name),
  label: MessageCode.make(label),
  parameters: Schema.Struct({ host: Schema.String }),
  permission: "operate",
  scope,
  confirm: false,
});

describe("PluginRegistry operations and webhooks", () => {
  it.effect("refuses an operation whose label isn't in the catalog, and builds no layer", () =>
    Effect.gen(function* () {
      const built = yield* Ref.make(false);
      const refused = yield* refusal([
        testPlugin("alpha", {
          operations: [operation("alpha.recheck", "alpha.recheck_label")],
          layer: Layer.effect(
            Sources,
            Ref.set(built, true).pipe(Effect.as({ source: Option.none() })),
          ),
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "The label of the operation alpha.recheck names alpha.recheck_label, which isn't in the plugin's catalog",
      );
      const wasBuilt = yield* Ref.get(built);
      assert.isFalse(wasBuilt);
    }),
  );

  it.effect(
    "refuses an operation under usine, another plugin's, twice, or with the scope target",
    () =>
      Effect.gen(function* () {
        const messages = yield* Effect.forEach(
          [
            [operation("usine.recheck")],
            [operation("beta.recheck")],
            [operation("alpha.recheck"), operation("alpha.recheck")],
            [operation("alpha.recheck", "alpha.unreachable", "target")],
          ],
          (operations) =>
            refusal([testPlugin("alpha", { operations })]).pipe(
              Effect.map(({ message }) => message),
            ),
        );
        assert.deepStrictEqual(messages, [
          "The operation usine.recheck of alpha doesn't start with alpha.",
          "The operation beta.recheck of alpha doesn't start with alpha.",
          "Two operations of alpha are named alpha.recheck",
          "The operation alpha.recheck has the scope target, which only the core's operations can",
        ]);
      }),
  );

  it.effect("refuses a webhook verified with a secret that the plugin doesn't declare", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          webhook: Option.some({
            signature: { scheme: "bearer", secret: SecretId.make("token") },
            maxBody: 1024,
          }),
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "The webhook of alpha is verified with the secret token, which the plugin doesn't declare",
      );
    }),
  );
});

describe("The bundled plugins", () => {
  it.effect("pass every check of the registry", () =>
    Effect.gen(function* () {
      const catalog = yield* StreamCatalog;
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["github.issue", "github.pr", "schedule"],
      );
    }).pipe(Effect.provide(bundledPluginRegistry)),
  );

  it.effect("have names that start no code of the core's catalog", () =>
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      const names = registry.plugins.map(({ name }) => name);
      assert.deepStrictEqual(names, ["github", "schedule"]);
      for (const code of Object.keys(catalog)) {
        const namespace = code.slice(0, code.indexOf("."));
        assert.notInclude(names, namespace, `${code} starts with a bundled plugin's name`);
      }
    }).pipe(Effect.provide(bundledPluginRegistry)),
  );
});

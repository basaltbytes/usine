import { assert, it } from "@effect/vitest";
import { MessageCatalogJson } from "@usine/api/catalog";
import { catalogEntries } from "@usine/api/messages";
import { MessageCode } from "@usine/core/message";
import { Operator } from "@usine/orchestrator/operator";
import { HostServices } from "../../../packages/orchestrator/src/plugins/host/services.ts";
import { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import type { OperationCall } from "@usine/plugin/operation";
import { Context, Effect, Layer, Ref, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";
import { toolPlugin } from "./support/tool-plugin.ts";

/** Reads `GET /api/catalog/messages` from the operator API with `services` in each request. */
const readCatalog = (services: Layer.Layer<never>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        apiRoutes.pipe(
          Layer.provide(apiCatalogs),
          HttpRouter.provideRequest(Layer.merge(Layer.mock(Operator)({}), services)),
        ),
        { disableLogger: true },
      ),
    ),
    ({ handler }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/catalog/messages")),
        );
        assert.strictEqual(response.status, 200);
        const text = yield* Effect.promise(() => response.text());
        return yield* Schema.decodeEffect(Schema.fromJsonString(MessageCatalogJson))(text);
      }),
    ({ dispose }) => Effect.promise(() => dispose()),
  );

it.effect("lists the core's codes and the codes in the manifest of each loaded plugin", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const plugin = toolPlugin(calls);
    const registry = yield* Layer.build(
      PluginRegistry.layer([plugin]).pipe(Layer.provide(HostServices.none)),
    );
    const catalog = yield* readCatalog(
      Layer.succeed(PluginRegistry, Context.get(registry, PluginRegistry)),
    );
    assert.strictEqual(catalog.locale, "en");
    const codes = Object.keys(catalog.messages);
    for (const { code } of [...catalogEntries, ...plugin.messages]) assert.include(codes, code);
    assert.strictEqual(codes.length, catalogEntries.length + plugin.messages.length);
    assert.deepStrictEqual(catalog.messages[MessageCode.make("tool.rechecked")], {
      message: "Checked {repository} again.",
      data: {
        type: "object",
        properties: { repository: { type: "string" } },
        required: ["repository"],
        additionalProperties: true,
      },
    });
    const notice = catalogEntries.find(({ title }) => title._tag === "Some");
    assert.isDefined(notice);
    if (notice !== undefined) assert.property(catalog.messages[notice.code], "title");
  }).pipe(Effect.scoped),
);

it.effect("lists the core's codes alone in setup mode, where no plugin loads", () =>
  Effect.gen(function* () {
    const catalog = yield* readCatalog(Layer.empty);
    assert.deepStrictEqual(
      Object.keys(catalog.messages).sort(),
      catalogEntries.map(({ code }) => code).sort(),
    );
  }),
);

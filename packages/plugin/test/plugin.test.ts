import { describe, expect, it } from "@effect/vitest";
import { MessageCode } from "@usine/core/message";
import { HostServiceName, PluginName } from "@usine/core/plugin";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { PluginSettings } from "../src/host.ts";
import { Operations } from "../src/operation.ts";
import { definePlugin, type Plugin } from "../src/plugin.ts";
import { Sources } from "../src/source.ts";

class Lent extends Context.Service<Lent, { readonly name: string }>()(
  "@usine/plugin/test/plugin.test/Lent",
) {}

/** The facts of the `lent` host service, which a settings check reads. */
class LentFacts extends Context.Service<LentFacts, { readonly kind: string }>()(
  "@usine/plugin/test/plugin.test/LentFacts",
) {}

const needsLent = Layer.effect(
  Sources,
  Effect.gen(function* () {
    yield* Lent;
    return { source: Option.none() };
  }),
).pipe(Layer.merge(Operations.none));

const readsFacts = Effect.gen(function* () {
  const { kind } = yield* LentFacts;
  yield* PluginSettings<{}>();
  return kind === "personal"
    ? [{ path: ["mode"], code: MessageCode.make("lender.mode_refused"), data: {} }]
    : [];
});

const manifest = {
  name: PluginName.make("lender"),
  settings: Schema.Struct({}),
  secrets: [],
  egress: [],
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
};

describe("definePlugin", () => {
  it("types a layer that needs an optional host service the plugin names", () => {
    const plugin: Plugin<{}, Lent> = definePlugin<{}, Lent>({
      ...manifest,
      uses: [HostServiceName.make("lent")],
      layer: needsLent,
    });
    expect(plugin.uses).toEqual(["lent"]);
  });

  it("refuses a layer that needs a service the plugin doesn't name", () => {
    // @effect-diagnostics missingLayerContext:off
    const plugin = definePlugin({
      ...manifest,
      uses: [],
      // @ts-expect-error -- `Lent` isn't one of the plugin's `Uses`.
      layer: needsLent,
    });
    // @effect-diagnostics missingLayerContext:error
    expect(plugin.layer).toBe(needsLent);
  });

  it("gives a plugin without a source or operations the empty handler layers", () => {
    const plugin = definePlugin({
      ...manifest,
      uses: [],
      layer: Layer.merge(Sources.none, Operations.none),
    });
    expect(plugin.name).toBe("lender");
  });

  it("types a settings check that reads the facts the plugin names", () => {
    const plugin = definePlugin<{}, Lent, LentFacts>({
      ...manifest,
      uses: [HostServiceName.make("lent")],
      layer: needsLent,
      checkSettings: Option.some(readsFacts),
    });
    expect(Option.isSome(plugin.checkSettings)).toBe(true);
  });

  it("refuses a settings check that reads facts the plugin doesn't name", () => {
    // @effect-diagnostics missingEffectContext:off
    const plugin = definePlugin<{}, Lent>({
      ...manifest,
      uses: [HostServiceName.make("lent")],
      layer: needsLent,
      // @ts-expect-error -- `LentFacts` isn't one of the plugin's `Facts`.
      checkSettings: Option.some(readsFacts),
    });
    // @effect-diagnostics missingEffectContext:error
    expect(Option.isSome(plugin.checkSettings)).toBe(true);
  });
});

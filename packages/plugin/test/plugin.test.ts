import { describe, expect, it } from "@effect/vitest";
import { HostServiceName, PluginName } from "@usine/core/plugin";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { definePlugin, type Plugin } from "../src/plugin.ts";
import { Sources } from "../src/source.ts";

class Lent extends Context.Service<Lent, { readonly name: string }>()(
  "@usine/plugin/test/plugin.test/Lent",
) {}

const needsLent = Layer.effect(
  Sources,
  Effect.gen(function* () {
    yield* Lent;
    return { source: Option.none() };
  }),
);

const manifest = {
  name: PluginName.make("lender"),
  settings: Schema.Struct({}),
  secrets: [],
  egress: [],
  streams: [],
  factoryEvents: [],
  messages: [],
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

  it("gives a plugin without a source the empty Sources layer", () => {
    const plugin = definePlugin({ ...manifest, uses: [], layer: Sources.none });
    expect(plugin.name).toBe("lender");
  });
});

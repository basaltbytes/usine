# @usine/plugin

The plugin contract for [usine](https://github.com/basaltbytes/usine). A plugin pairs a serializable manifest (name, settings schema, secrets, egress rules, streams, messages, webhook, operations, tools, and effects) with an Effect `Layer` that provides runtime handlers against server host services.

APIs in `0.x` can change between minor releases. The package depends only on `@usine/core` and re-exports the core types that plugin authors need.

## Installation

Requires Node.js 22 or later. Declare `@usine/plugin` and `effect` as peer dependencies in your plugin's `package.json` so the server loads one copy of each at runtime. Install `@usine/plugin` from the `next` channel, and the version of `effect` that the server uses:

```sh
npm install --save-peer @usine/plugin@next effect@4.1.7
```

Or with pnpm:

```sh
pnpm add --save-peer @usine/plugin@next effect@4.1.7
```

To check the version of `effect`, run `npm view @usine/server@next dependencies.effect`. If users install your plugin from a Git repository that builds it, add both packages to `devDependencies` too.

## Usage

Use `definePlugin` to check a plugin's manifest and layer types where the plugin is declared, then export it as the default export:

```ts
import { definePlugin, PluginName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Schema } from "effect";

const Settings = Schema.Struct({
  greeting: Schema.NonEmptyString.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("hello")),
  ),
});

const token = SecretId.make("token");

export const examplePlugin = definePlugin({
  name: PluginName.make("example"),
  settings: Settings,
  secrets: [{ id: token, description: "API token for the remote service", required: true }],
  egress: [],
  uses: [],
  streams: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.mergeAll(Sources.none, Operations.none),
});

export default examplePlugin;
```

For a standalone template with a trigger source, webhook verification, operations, preflight, and factory event listener, see the [echo example plugin](https://github.com/basaltbytes/usine/tree/main/examples/plugins/echo).

## Exports

| Subpath | Purpose |
| --- | --- |
| `@usine/plugin` | `definePlugin`, `Plugin`, `PluginHandlers`, `PluginError`, `SecretDeclaration`, and core IDs |
| `@usine/plugin/stream` | `StreamDescriptor`, stream flags, and CEL `Environment` types |
| `@usine/plugin/source` | `TriggerSource`, `Sources`, `SourceContext`, `TriggerIntake`, `Observation`, `CurrentItem`, `sourceItemKey` |
| `@usine/plugin/host` | `Host`, `PluginSettings`, `PluginSecrets`, `PluginHttp`, `PluginCursors`, `PluginFailures`, `restrictEgress` |
| `@usine/plugin/webhook` | `WebhookDeclaration`, `WebhookSignature`, `WebhookDelivery`, `DeliveryRefused`, `MAX_WEBHOOK_BODY` |
| `@usine/plugin/operation` | `OperationDescriptor`, `Operations`, `OperationHandler`, `OperationCall`, `OperationOutcome`, `OperationRefusal` |
| `@usine/plugin/tool` | `ToolSpec`, `ToolHandler`, `ToolHandlers`, `toolHandlers`, `ToolContext`, `ToolRefusedError` |
| `@usine/plugin/effect` | `EffectSpec`, `EffectPlan`, `EffectDefinition`, `EffectHandlers`, `effectHandlers`, `BoundEffect`, `EFFECT_MOMENTS` |
| `@usine/plugin/factory-events` | `FactoryEventListener`, `FactoryEvent`, `FactoryEventKind`, `FactoryEventSequence` |
| `@usine/plugin/settings-check` | `SettingsCheck`, `SettingsProblem`, `CandidateHost` |
| `@usine/plugin/preflight` | `Preflight`, `preflight`, `PluginPreflight`, `PreflightFinding` |
| `@usine/plugin/message` | `MessageDeclaration`, `MessageCode`, `MessageTemplate`, `renderMessage` |
| `@usine/plugin/manifest` | `manifestJson`, `PluginManifestJson`, `ManifestEncodingError` |
| `@usine/plugin/testing` | `testLayer`, `testHost`, `TestHost`, `checkReportedCodes` |

## Documentation

- [Write a server plugin](https://docs.usine.dev/guides/write-a-plugin/)
- [Install a plugin](https://docs.usine.dev/guides/install-a-plugin/)
- [Plugins reference](https://docs.usine.dev/reference/configuration/plugins/)

## Contributing

From the [usine monorepo](https://github.com/basaltbytes/usine), run checks and tests with Turborepo:

```sh
pnpm exec turbo run check --filter=@usine/plugin
pnpm exec turbo run test --filter=@usine/plugin
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and report issues in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

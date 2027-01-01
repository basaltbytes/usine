# @usine/config

Versioned configuration models, validation, revision stores, and folder import/export for [usine](https://github.com/basaltbytes/usine). It parses `usine.yaml`, project loop files, and agent Markdown files, checks CEL expressions and references, and commits atomic revisions in memory or SQLite.

This package is on 0.x; APIs can change between minor releases.

## Installation

Requires Node.js 22 or newer and `effect` as a peer dependency.

```sh
npm install @usine/config effect
# or
pnpm add @usine/config effect
```

## Usage

Parse `usine.yaml` with `makeConfigParser` and read the current snapshot from an in-memory `ConfigurationStore`:

```ts
import { ConfigurationStore } from "@usine/config/configuration";
import { InstancePath } from "@usine/config/file";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser, makeConfigParser } from "@usine/config/parser";
import { makeStreamCatalog } from "@usine/config/stream";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { Effect, Layer } from "effect";

const program = Effect.gen(function* () {
  const streams = yield* makeStreamCatalog([]);
  const parser = makeConfigParser(makeExpressionEngine(), streams);
  const config = yield* parser.parseUsineYaml(
    InstancePath.make("usine.yaml"),
    "version: 2\nrepos:\n  - name: acme/app\n",
  );
  const storeLayer = memoryConfigurationLayer.pipe(
    Layer.provide(Layer.succeed(ConfigParser)(parser)),
  );
  const current = yield* Effect.gen(function* () {
    const store = yield* ConfigurationStore;
    return yield* store.read;
  }).pipe(Effect.provide(storeLayer));
  return { repos: config.repos.length, revision: current.number };
});
```

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/config/agent` | `AgentFile` and `InvalidAgent` schemas. |
| `@usine/config/board` | Board lane and item-state schemas (`Lane`, `LaneSource`). |
| `@usine/config/configuration` | `ConfigurationStore`, `commit`, `replay`, and `revertConfiguration`. |
| `@usine/config/effect` | `EffectRegistry` and loop effect validation. |
| `@usine/config/factory` | `UsineConfig`, `Settings`, `ManagedRepo`, and worker schemas. |
| `@usine/config/file` | `InstancePath`, `ConfigFileError`, and `FactoryConfigError`. |
| `@usine/config/brain-form` | Conversions between the stored `options` of a brain and the `effort` of its form JSON. |
| `@usine/config/folder-codec` | `ConfigurationFolder` strict import/export and form codecs. |
| `@usine/config/instance` | `LoadedInstance`, warning diagnostics, and `supervisorHarnesses`. |
| `@usine/config/instance-folder` | `InstanceFolder` loader that quarantines invalid loops and agents. |
| `@usine/config/label` | Declared label schemas (`DeclaredLabel`, `DeclaredLabels`). |
| `@usine/config/loop` | `LoopFile`, `LoopLabels`, `QuarantinedLoop`, and `evaluateLoopPriority`. |
| `@usine/config/memory` | `memoryConfigurationLayer` in-memory `ConfigurationStore`. |
| `@usine/config/parser` | `ConfigParser`, `makeConfigParser`, `parseAgentFile`, and formatters. |
| `@usine/config/payload-slices` | `loopEnvironment` and `repositoryContext` for CEL evaluation. |
| `@usine/config/plugin` | `PluginEntry`, `PluginCatalog`, and `pluginEntryProblems`. |
| `@usine/config/project` | `Project`, `matchesLoop`, `migrateProjects`, and `labelsForRepository`. |
| `@usine/config/selector` | `Selector`, `ValidSelector`, and `matchesSelector`. |
| `@usine/config/sqlite` | `sqliteConfigurationLayer` and startup SQLite readers. |
| `@usine/config/stream` | `StreamCatalog`, `makeStreamCatalog`, and `Trigger` helpers. |
| `@usine/config/tool` | `ToolRegistry` and `toolProblem` validation. |
| `@usine/config/yaml/writer` | `writeYaml`, `updateYaml`, and `updateFrontmatter`. |

## Documentation

- [Configuration settings](https://docs.usine.dev/reference/configuration/settings/)
- [Projects and registry](https://docs.usine.dev/reference/configuration/projects/)
- [Loops](https://docs.usine.dev/reference/configuration/loops/) and [Agents](https://docs.usine.dev/reference/configuration/agents/)
- [Configuration revisions](https://docs.usine.dev/reference/configuration/config/) and [Import and export](https://docs.usine.dev/reference/configuration/import-export/)
- [Storage and configuration architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/storage-and-config.mdx)

## Contributing

From the [usine](https://github.com/basaltbytes/usine) monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/config
pnpm exec turbo run test --filter=@usine/config
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines and open issues at [basaltbytes/usine/issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

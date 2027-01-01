# @usine/engine

Durable run engine for [usine](https://github.com/basaltbytes/usine). It records trigger events in an idempotent ledger, drives runs through approval, execution, retry, CI wait, and cancellation, and persists state through a SQLite adapter.

APIs under 0.x can change between minor releases.

## Installation

Install `@usine/engine` with its `effect` peer dependency. Requires Node.js 22 or later.

```bash
npm install @usine/engine effect
```

```bash
pnpm add @usine/engine effect
```

## Usage

Read saved runs from an existing `.usine/runtime.sqlite` database without starting execution or migrations using `runReaderLayer` and `RunReader`:

```ts
import { InstanceDirectory } from "@usine/core/instance";
import { runReaderLayer } from "@usine/engine/local-sqlite";
import { RunReader } from "@usine/engine/run-reader";
import { Effect } from "effect";

const directory = InstanceDirectory.make("/path/to/usine-instance");

const program = Effect.gen(function* () {
  const reader = yield* RunReader;
  const recent = yield* reader.list({ closedLimit: 20 });

  for (const summary of recent) {
    console.log(summary.run.id, summary.run.loop, summary.run.state._tag);
  }
}).pipe(Effect.provide(runReaderLayer(directory)));

await Effect.runPromise(program);
```

To run the full engine on Node.js, compose `layer(instanceDirectory)` from `@usine/engine/local-sqlite` with `StepExecutor`, `TriggerCondition`, `LoopEffects`, and `BillingPools`.

## Exports

`@usine/engine` exposes platform-free engine ports alongside its Node SQLite adapter under subpath exports.

| Subpath | Description |
| --- | --- |
| `./engine` | `RunEngine`, `layerWithDatabase`, `Submission`, `RetryRequest`, `RunAgainRequest`, `ReconcileInterval`, and engine errors. |
| `./local-sqlite` | Node SQLite adapter: `localSqliteLayer`, `layer`, `observationLayer`, `runReaderLayer`, `runtimeStoreReaderLayer`, `pendingMigrations`, `recordStoreVersion`, `backup`, `isCurrentBackup`, and `SqliteReader`. |
| `./database` | `RunDatabase`, `RunDatabaseClient`, `ReadSnapshot`, `TranscriptCodec`, and project migration helpers. |
| `./run-reader` | `RunReader` queries (`inspect`, `summary`, `list`, `closed`, `forItems`, `board`, `evidence`, `transcript`, `revision`). |
| `./step-executor` | `StepExecutor` port, `StepExecution`, `WorkerLease`, and `ExecutionSink`. |
| `./trigger-condition` | `TriggerCondition` port, `TriggerRecheck`, and `AdmissionSettings`. |
| `./transcript` | `TranscriptEntry`, `TranscriptSequence`, and `TranscriptQuery` variants. |
| `./step-outputs`, `./step-outputs/memory`, `./step-outputs/sqlite` | `StepOutputStore` port with in-memory and SQLite layers. |
| `./effects` | `LoopEffects`, `EffectApplications`, `EffectRunner`, and `ToolCalls`. |
| `./cycle-budget` | `CycleBudgets` per-item cycle counters, limits, and reset asks. |
| `./loop-control` | `LoopControl` pause and resume state for loops. |
| `./loop-subscriptions` | `LoopSubscriptions` per-loop trigger subscription watermarks. |
| `./item-projection` | `ItemProjectionReader`, `ItemProjectionWriter`, and `ItemActivity`. |
| `./repository-label-projection` | `RepositoryLabelProjectionReader` and `RepositoryLabelProjectionWriter`. |
| `./run-checks` | `RunCheckRuns` persisted check-run records. |
| `./activity` | `ActivityLog` factory audit log and retention sweep. |
| `./attention` | `AttentionAcknowledgements` dismissed attention entries. |
| `./board-moves` | `BoardMoves` audit log of operator lane moves. |
| `./pull-request-merges` | `PullRequestMerges` records of merged pull requests. |
| `./cursor` | `CursorStore` typed storage for trigger watermarks and ETags. |
| `./factory-events` | `FactoryEvents` outbox for run and attention-need events. |

## Documentation

- [Run lifecycle](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx)
- [Storage and configuration](https://github.com/basaltbytes/usine/blob/main/docs/architecture/storage-and-config.mdx)
- [Back up instance state](https://docs.usine.dev/guides/back-up-instance-state/)
- [Work with runs](https://docs.usine.dev/guides/work-with-runs/)

## Contributing

Run checks and tests from the monorepo root:

```bash
pnpm install
pnpm exec turbo run check --filter=@usine/engine
pnpm exec turbo run test --filter=@usine/engine
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines, or report problems in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

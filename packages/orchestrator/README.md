# @usine/orchestrator

Embeddable runtime composition for [usine](https://github.com/basaltbytes/usine). It connects stored configuration, plugin trigger sources, the durable run engine, worker executors, supervisor conversations, and the operator service into Effect layers that run in-process.

APIs under 0.x can change between minor releases.

## Installation

Install `@usine/orchestrator` with its `effect` peer dependency. Requires Node.js 22 or later.

```bash
npm install @usine/orchestrator effect
```

```bash
pnpm add @usine/orchestrator effect
```

## Usage

Compose `runtimeLayer` (with `CurrentInstance`, `LoadedPlugins`, `SourceFailures`, `ChangeBus`, and `BillingPools` provided) to read instance state through `Operator` and `WorkerStatus`, then start trigger polling and CI reconciliation with `Orchestrator.run`:

```ts
import { Operator } from "@usine/orchestrator/operator";
import { Orchestrator } from "@usine/orchestrator/orchestrator";
import { WorkerStatus } from "@usine/orchestrator/worker-status";
import { Effect } from "effect";

const runFactory = Effect.gen(function* () {
  const operator = yield* Operator;
  const workers = yield* WorkerStatus;
  const orchestrator = yield* Orchestrator;

  const overview = yield* operator.overview;
  const slots = yield* workers.slots;
  yield* Effect.logInfo("Factory ready", {
    projects: overview.projects.length,
    workers: slots.length,
  });

  // Runs plugin trigger sources, factory events, and CI reconciliation until interrupted.
  return yield* orchestrator.run;
});
```

When GitHub credentials are not configured yet, `operatorObservationLayer` from `@usine/orchestrator/runtime` provides read-only `OperatorObservation` and `OperatorConfiguration` services without starting workers or triggers.

## Exports

`@usine/orchestrator` exposes 45 subpath exports grouped by runtime area.

| Subpaths | Description |
| --- | --- |
| `./orchestrator`, `./runtime`, `./current-instance`, `./credentials`, `./idle-triggers` | `Orchestrator`, `runtimeLayer`, `operatorObservationLayer`, `gitHubAppLayer`, `personalGitHubLayer`, `CurrentInstance`, code-host credentials, and idle trigger stubs. |
| `./scheduler`, `./worker-status`, `./local`, `./ssh`, `./exe-dev`, `./cloudflare` | Worker slot scheduler, `WorkerStatus`, and engine layers for local, SSH, exe.dev, and Cloudflare workers. |
| `./operator`, `./operator/core-operations`, `./operator/http`, `./board/projection`, `./run-checks` | `Operator` and `OperatorObservation`, core operations, HTTP projections, board projections, and GitHub check-run publishing. |
| `./loop-trigger`, `./plugins/*` (`adapters`, `host`, `loaded`, `operations`, `registry`, `save-checks`, `settings-check`, `source-failures`, `supervisor`, `webhook`) | Loop triggers, plugin loader records, contract adapters, host services, registry, settings/save checks, webhooks, and `PluginSupervisor`. |
| `./conversation`, `./conversation/*` (`access`, `events`, `store`, `memory`, `sqlite`, `sqlite/events`, `permissions`, `permissions/acting`, `permissions/store`, `permissions/memory`, `permissions/sqlite`) | Supervisor `Conversations`, event journals, access checks, permission requests, and memory or SQLite stores. |
| `./computers`, `./computers/memory`, `./computers/sqlite` | `Computers` service for member-linked machines with memory and SQLite stores. |
| `./walkthrough-review`, `./walkthrough-review/memory`, `./walkthrough-review/sqlite` | `WalkthroughReviewStore` for per-member review marks with memory and SQLite adapters. |

## Documentation

- [Architecture overview](https://github.com/basaltbytes/usine/blob/main/docs/architecture/index.mdx)
- [Operator surfaces](https://github.com/basaltbytes/usine/blob/main/docs/architecture/operator-surfaces.mdx)
- [Workers and the gateway](https://github.com/basaltbytes/usine/blob/main/docs/architecture/workers-and-gateway.mdx)
- [Loops](https://docs.usine.dev/reference/configuration/loops/), [workers](https://docs.usine.dev/reference/configuration/workers/), and [plugins](https://docs.usine.dev/reference/configuration/plugins/) reference

## Contributing

Run checks and tests from the monorepo root:

```bash
pnpm install
pnpm exec turbo run check --filter=@usine/orchestrator
pnpm exec turbo run test --filter=@usine/orchestrator
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines, or report problems in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

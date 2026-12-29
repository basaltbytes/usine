# @usine/durable

Durable attempt runtime for [usine](https://github.com/basaltbytes/usine). It runs an event-driven coordinator that manages each attempt's child sessions and persists transitions, outbox envelopes, and operator interventions to an attempt journal so unfinished attempts resume after an orchestrator restart.

APIs in 0.x can change between minor releases.

## Installation

```sh
pnpm add @usine/durable effect
# or
npm install @usine/durable effect
```

Requires Node.js 22.19 or later and `effect` as a peer dependency.

## Usage

Compose `layer` from `@usine/durable/live` with the shared `Harnesses` registry and your SQLite `SqlClient`, then run attempts through `AttemptRuntime`:

```ts
import { Effect, Layer } from "effect";
import { harnessesLive } from "@usine/agents/harness/node";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import { type AttemptRequest, AttemptRuntime } from "@usine/durable/attempt-runtime";
import { layer as durableLayer } from "@usine/durable/live";

// Provide a SqlClient layer alongside harnessesLive when running this layer.
export const attemptRuntimeLayer = durableLayer.pipe(Layer.provide(harnessesLive));

export const runAttempt = (request: AttemptRequest, sink: AttemptChannel.Sink) =>
  Effect.gen(function* () {
    const runtime = yield* AttemptRuntime;
    return yield* runtime.execute(request, sink);
  });
```

For tests without real harness processes or SQLite, use `layer` from `@usine/durable/testing` to drive child sessions through `StubChildren`.

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/durable/attempt-runtime` | `AttemptRuntime` service contract, `AttemptRequest`, `StoredRequest`, `AttemptReport`, `FinishedAttempt`, and `harvestedResult`. |
| `@usine/durable/live` | Node layers (`layer`, `coordinatorLayer`, `memoryLayer`, `childBackendLayer`) composing the coordinator with SQLite or in-memory journals and `@usine/agents`. |
| `@usine/durable/testing` | Test layers (`layer`, `stubChildBackendLayer`, `stubAttemptRuntime`) with `StubChildren` and `StubStorage`. |
| `@usine/durable/coordinator/journal` | `AttemptJournal` port, snapshot and transition schemas (`CoordinatorSnapshot`, `Transition`, `Delegation`, `ChildProgress`), `JournalError`, and `StaleRevision`. |
| `@usine/durable/coordinator/memory` | In-memory `AttemptJournal` adapter (`memoryAttemptJournalLayer`). |
| `@usine/durable/coordinator/sqlite` | SQLite `AttemptJournal` adapter (`sqliteAttemptJournalLayer`) with embedded migrations over Effect `SqlClient`. |

## Documentation

- [Core concepts](https://docs.usine.dev/get-started/concepts/)
- [Attempt execution architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/execution.mdx)
- [Run lifecycle architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx)

## Contributing

Run checks and tests for this package from the monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/durable
pnpm exec turbo run test --filter=@usine/durable
```

Read [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) before opening a pull request, or report bugs on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

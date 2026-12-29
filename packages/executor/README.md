# @usine/executor

Worker execution package for [usine](https://github.com/basaltbytes/usine). It defines the platform-free `Executor` contract for worker preflight, scoped checkout preparation, attempt launch, recovery, and cancellation, along with adapters for local processes, Linux SSH and container machines, exe.dev VMs, and Cloudflare sandboxes.

APIs in 0.x can change between minor releases.

## Installation

```sh
pnpm add @usine/executor effect
# or
npm install @usine/executor effect
```

Requires Node.js 22 or later and `effect` as a peer dependency.

## Usage

Prepare and launch an attempt inside an Effect scope. Closing the scope stops active sessions, removes the checkout, and releases credentials when the run finishes or stops:

```ts
import { Effect } from "effect";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import { type CheckoutRequest, Executor } from "@usine/executor";

export const runAttempt = (request: CheckoutRequest, sink: AttemptChannel.Sink) =>
  Effect.scoped(
    Effect.gen(function* () {
      const executor = yield* Executor;
      const prepared = yield* executor.prepare(request);
      return yield* prepared.launch(sink);
    }),
  );
```

Provide `Executor` with `layer` from `@usine/executor/local`, `@usine/executor/ssh`, `@usine/executor/exe-dev`, or `@usine/executor/cloudflare`, together with `AttemptRuntime`, `Harnesses`, and `CodeHost`.

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/executor` | Platform-free `Executor`, `CodeHost`, `WorkerMachines`, `AttemptTools`, `CheckoutRequest`, `AttemptWorkspace`, `PreflightReport`, reattachment helpers, and typed errors. |
| `@usine/executor/local` | Local machine executor (`layer`, `LocalExecutorOptions`, `HarnessProbe`). |
| `@usine/executor/ssh` | Linux SSH, container, and provisioned-machine executor (`layer`, `SshWorkers`, `ATTEMPT_IMAGE`, `sshWorkerRecordsFor`, and provisioner option types). |
| `@usine/executor/exe-dev` | exe.dev VM executor (`layer`, `ExeDevExecutorOptions`, `GitHubIntegration`, `CredentialGrantMinutes`). |
| `@usine/executor/cloudflare` | Cloudflare sandbox executor (`layer`, `CloudflareWorkers`, `CloudflareExecutorOptions`). |
| `@usine/executor/gateway` | `gatewayModelRouteFor`, which opens a renewable SSH-forwarded `ModelRoute` through a worker gateway. |
| `@usine/executor/supervisor` | Supervisor placements (`containerSandboxLayer`, `hostPlacementLayer`, `makeComputerSeats`), source exports, host model routing, and `ConversationHomes` (`fileHomesLayer`). |
| `@usine/executor/host-login-lock` | `hostLoginLockLayer`, which serializes harness commands that refresh a shared host login. |
| `@usine/executor/check-limit` | `withinCheckLimit` and `isUnansweredCheck` for bounding worker preflight checks to 60 seconds. |

## Documentation

- [Workers guide](https://docs.usine.dev/guides/workers/)
- [Workers configuration reference](https://docs.usine.dev/reference/configuration/workers/)
- [Configure a gateway](https://docs.usine.dev/guides/configure-a-gateway/)
- [Workers and gateway architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/workers-and-gateway.mdx)
- [Attempt execution architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/execution.mdx)

## Contributing

Run checks and tests for this package from the monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/executor
pnpm exec turbo run test --filter=@usine/executor
```

Read [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) before opening a pull request, or report bugs on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

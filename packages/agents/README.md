# @usine/agents

Agent harness layer for [usine](https://github.com/basaltbytes/usine). It defines the platform-free harness catalog, role admission rules, prompt assembly, preflight checks, and child backends for Claude Code, Codex, OpenCode, Pi, and Antigravity.

APIs in 0.x can change between minor releases.

## Installation

```sh
pnpm add @usine/agents effect
# or
npm install @usine/agents effect
```

Requires Node.js 22 or later and `effect` as a peer dependency.

## Usage

Compose the production harness runtimes with `childDispatcherLayer` to provide `ChildBackend` across all registered harnesses:

```ts
import { Layer } from "effect";
import { childDispatcherLayer } from "@usine/agents/children";
import { harnessesLive } from "@usine/agents/harness/node";

export const childBackendLayer = childDispatcherLayer.pipe(Layer.provide(harnessesLive));
```

Open a role-neutral session directly through `Harnesses`, which checks brain admission before starting the adapter:

```ts
import { Effect } from "effect";
import { continuationPolicy } from "@usine/agents/continuation";
import { type SessionSpec, StartPrompt } from "@usine/agents/harness/contract";
import { Harnesses } from "@usine/agents/harness/node";
import { ChildSessionJournal, RestartState } from "@usine/agents/runtime";

export const openSession = (spec: SessionSpec, prompt: string) =>
  Effect.gen(function* () {
    const harnesses = yield* Harnesses;
    const runtime = yield* harnesses.runtime(spec.session.brain.harness);
    const policy = yield* continuationPolicy(spec, prompt, RestartState.make({})).pipe(
      Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
    );
    return yield* runtime.open(spec, StartPrompt.make({ text: prompt }), policy);
  });
```

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/agents/harness` | Platform-free harness `catalog`, descriptor schemas, role specs (`codingAgent`, `supervisor`), and admission helpers (`admitBrain`, `admitSupervisor`). |
| `@usine/agents/harness/contract` | Role-neutral session and structured completion types (`SessionSpec`, `StartPrompt`, `StartResume`, `NativeSession`, `Completion`, `CompletionError`). |
| `@usine/agents/harness/registry` | Platform-free `Harnesses` service tag and registration errors (`HarnessRegistrationError`, `UnknownHarnessError`). |
| `@usine/agents/harness/node` | Node harness composition (`harnessesLive`, `harnessesLayer`, `harnessesLiveFrom`), `HarnessRuntime`, and `ProbeTarget`. |
| `@usine/agents/children` | `childDispatcherLayer`, which routes `ChildBackend` calls to the registered harness runtime. |
| `@usine/agents/continuation` | Recovery and continuation helpers (`childContinuation`, `continuationPolicy`, `continuationPlan`, `taskTurn`, `operatorTurn`). |
| `@usine/agents/runtime` | Platform-free `ChildBackend`, `ChildRequest`, `RunningSession`, `ChildSessionJournal`, `HostLoginLock`, `RestartState`, and typed session errors. |
| `@usine/agents/prompt` | Parent and child prompt builders (`assemblePrompt`, `assembleChildPrompt`). |
| `@usine/agents/preflight` | `preflight` readiness check and CLI version helpers. |
| `@usine/agents/supervisor` | `runSupervisorTurn`, `SupervisorTurn`, `SupervisorSeat`, `SupervisorPlacement`, and host tool sets. |
| `@usine/agents/child-host` | `ChildHost` targets (`LocalProcess`, `RemoteShell`, `ExecShell`), shell quoting, stdin secret transport, and remote stop scripts. |
| `@usine/agents/child-host/owner` | Child process lifecycle helpers (`startChildProcess`, `stopChildProcess`, `ChildProcessLost`). |
| `@usine/agents/antigravity` | Antigravity runtime, child layer, and ACP server service (`antigravityRuntime`, `antigravityChildLayer`, `AntigravityAcpServer`, `antigravityAcpServerLive`). |
| `@usine/agents/claude` | Claude Code runtime, child layer, and SDK service (`claudeRuntime`, `claudeChildLayer`, `ClaudeSdk`, `claudeSdkLive`). |
| `@usine/agents/codex` | Codex runtime, child layer, and app-server service (`codexRuntime`, `codexChildLayer`, `CodexAppServer`, `codexAppServerLive`). |
| `@usine/agents/pi` | Pi runtime, child layer, and SDK service (`piRuntime`, `piChildLayer`, `PiSdk`, `piSdkLive`). |
| `@usine/agents/pi/authentication` | Pi credential classification and billing pool helpers (`splitPiModel`, `piAuthentication`, `requiredPiPool`, `resolvePiPool`). |
| `@usine/agents/pi/refusal` | Pi turn error and capacity-limit classification (`piFailure`, `failedPiTurn`). |
| `@usine/agents/openai-prices` | Bundled OpenAI token pricing lookup (`openAiPrice`). |
| `@usine/agents/http-dispatcher` | Node process-wide undici HTTP dispatcher and proxy setup (`installHttpDispatcher`, `HttpDispatcherError`). |

## Documentation

- [Agents reference](https://docs.usine.dev/reference/configuration/agents/)
- [Write an agent](https://docs.usine.dev/guides/write-an-agent/)
- [Worker preflight](https://docs.usine.dev/guides/run-worker-preflight/)
- [Attempt execution architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/execution.mdx)

## Contributing

Run checks and tests for this package from the monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/agents
pnpm exec turbo run test --filter=@usine/agents
```

Read [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) before opening a pull request, or report bugs on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

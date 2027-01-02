# @usine/core

Shared domain model for [usine](https://github.com/basaltbytes/usine). It defines the branded identifiers, Effect schemas, typestate run machine, and typed attempt-failure taxonomy used across every other usine package.

APIs under 0.x can change between minor releases.

## Installation

Install `@usine/core` alongside its `effect` peer dependency. Requires Node.js 22 or later.

```bash
npm install @usine/core effect
```

```bash
pnpm add @usine/core effect
```

## Usage

Import models from subpath entry points rather than the package root. Run state transitions accept only valid source states, so invalid transitions fail type-checking.

```ts
import { MAX_AUTO_ATTEMPTS, shouldAutoRetry } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import * as RunState from "@usine/core/run/state";

const pending = RunState.Pending.make();
const waiting = RunState.awaitApproval(pending);
const queued = RunState.approve(waiting);
const running = RunState.start(queued);
const succeeded = RunState.succeed(running);

const actions = RunState.operatorActions(succeeded);
// { approve: false, retry: false, cancel: false, runAgain: true, ... }

const failure = InfraFailure.make({
  message: "SSH connection timed out",
  cause: new Error("ETIMEDOUT"),
});

const retryable = shouldAutoRetry({
  failure,
  earlier: [],
  maxAutoAttempts: MAX_AUTO_ATTEMPTS,
});
// true
```

## Exports

`@usine/core` exposes 62 platform-free subpath exports grouped by domain.

| Subpaths | Description |
| --- | --- |
| `./event` | `Event`, `EventId`, and `DedupKey` schemas for trigger matches and approvals. |
| `./run`, `./run/*` (`state`, `approval`, `again`, `submission`) | `Run`, `RunId`, `CiFixRun`, typestate `RunState` transitions, approval sources, run-again records, and `SubmissionResult`. |
| `./step`, `./step/*` (`result`, `harvest`, `output`) | `Step`, `StepName`, `StepResult` (`Commit`, `PullRequest`, `Comment`), checkout/comment harvesting, and step output metadata. |
| `./attempt`, `./attempt/*` (`channel`, `failure`, `outcome`, `salvage`, `start`, `trust`) | `Attempt`, automatic retry rules, versioned channel envelopes, `AttemptFailure` taxonomy, outcomes, salvage records, start reasons, and the decision whether an attempt loads the repository's configuration. |
| `./agent`, `./agent/*` (`brain`, `capability`, `mark`, `model-catalog`, `pool`, `provider`, `session`) | `Agent`, `BrainSpec`, `Harness`, harness capabilities, brand marks, the models and efforts to suggest for each harness, billing pools, model provider catalog, and session events. |
| `./loop`, `./trigger`, `./expression`, `./tool`, `./effect`, `./ci`, `./merge`, `./check-run` | Loop definitions, schedule triggers, CEL expression sources, agent tools, effect records, CI handoff policies, merge refusals, and check runs. |
| `./instance`, `./project`, `./repository`, `./item`, `./label`, `./pull-request`, `./files`, `./worker`, `./computer`, `./configuration`, `./plugin` | Core identities and schemas for instances, projects, repositories, items, labels, pull requests, files, workers, computers, configuration, and plugins. |
| `./activity`, `./attention`, `./changes`, `./conversation`, `./permission-request`, `./cycle-budget`, `./factory-event`, `./retry`, `./upgrade`, `./cursor` | Activity log entries, attention keys, change bus, conversations, permission requests, cycle budgets, factory events, retry utilities, upgrade versions, and cursors. |
| `./access`, `./operator`, `./github-identity`, `./credential/request` | Access permissions, operator actor identities, GitHub identity types, and origin-checked credential requests. |
| `./message`, `./can`, `./display`, `./checks`, `./json-key`, `./node-version` | ICU message formatting, capability flags (`Can`), display helpers, shared schema checks, canonical JSON keys, and the minimum Node.js version check. |

## Documentation

- [Core concepts](https://docs.usine.dev/get-started/concepts/)
- [Architecture overview](https://github.com/basaltbytes/usine/blob/main/docs/architecture/index.mdx)
- [Run lifecycle](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx)

## Contributing

Run checks and tests from the monorepo root:

```bash
pnpm install
pnpm exec turbo run check --filter=@usine/core
pnpm exec turbo run test --filter=@usine/core
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines, or report problems in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

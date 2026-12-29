# @usine/github

GitHub integration for [usine](https://github.com/basaltbytes/usine). It authenticates as a GitHub App installation or a personal account, polls repository issues and pull requests, reads CI states and diffs, mints scoped attempt tokens, and writes labels, issues, check runs, and merges.

This package is on 0.x; APIs can change between minor releases.

## Installation

Requires Node.js 22 or newer and `effect` as a peer dependency.

```sh
npm install @usine/github effect
# or
pnpm add @usine/github effect
```

## Usage

Compose `GitHubIdentity` from local App credentials (`<instance>/.usine/github-app.json` or `USINE_GITHUB_APP_ID` and `USINE_GITHUB_PRIVATE_KEY`) and list accessible repositories:

```ts
import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { GitHubApp } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { appIdentityLayer } from "@usine/github/identity/app";
import { localSecretsLayer } from "@usine/github/local-secrets";
import { Effect, Layer } from "effect";

const identityLayer = appIdentityLayer.pipe(
  Layer.provide(GitHubApp.layer),
  Layer.provide(localSecretsLayer(InstanceDirectory.make("/srv/usine"))),
  Layer.provide(Layer.mergeAll(NodeHttpClient.layerUndici, NodeFileSystem.layer, NodePath.layer)),
);

const program = Effect.gen(function* () {
  const identity = yield* GitHubIdentity;
  return yield* identity.repositories;
}).pipe(Effect.provide(identityLayer));
```

Every subpath is platform-free; provide `HttpClient`, `FileSystem`, `Path`, and `Digest` layers at the application boundary.

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/github/account` | `readAccount`, `GitHubAccount`, and `repositoryOwners`. |
| `@usine/github/blobs` | `GitHubBlobs` text-blob reader with bounded disk caching. |
| `@usine/github/check-writer` | `GitHubCheckWriter` and `CheckRunReport` for check runs. |
| `@usine/github/checks` | `GitHubChecks` for CI rollups, log excerpts, and workflow reruns. |
| `@usine/github/diagnosis` | `GitHubAccessInspector`, `classifyAccess`, and `AccessReport`. |
| `@usine/github/failure` | Failure classifiers (`isAccessRefusal`, `latestPollAt`, `failureLogFields`). |
| `@usine/github/failure-streaks` | `advance` and `REPORTED_STREAK` for consecutive poll failures. |
| `@usine/github/file-changes` | Diff models (`FileChanges`, `ChangedFile`, `PullRequestFilesQuery`). |
| `@usine/github/files` | `GitHubFiles` cached PR diff and commit comparison reader. |
| `@usine/github/github-app` | `GitHubApp` installation discovery, access checks, and scoped tokens. |
| `@usine/github/identity` | `GitHubIdentity`, `RepositoryToken`, `GitHubWriter`, and `CheckRunAccess`. |
| `@usine/github/identity/app` | `appIdentityLayer` backed by `GitHubApp`. |
| `@usine/github/identity/personal` | `personalIdentityLayer` backed by `gh` or `USINE_GITHUB_TOKEN`. |
| `@usine/github/issue-writer` | `GitHubIssueWriter` for creating GitHub issues. |
| `@usine/github/item` | `GitHubItemNumber`, `GitHubItemKey`, and `gitHubItemKey`. |
| `@usine/github/item-history` | `GitHubItemHistory` timeline reader for writer actions. |
| `@usine/github/item-writer` | `GitHubItemWriter` and `ItemLabelMutation` for item labels. |
| `@usine/github/items` | Stream names, `gitHubItemFacts`, `needsCiFix`, and `gitHubApprovalNotes`. |
| `@usine/github/label-writer` | `GitHubLabelWriter` and `NewRepositoryLabel` for repository labels. |
| `@usine/github/local-secrets` | `localSecretsLayer` and `.usine/github-app.json` file helpers. |
| `@usine/github/merge` | `GitHubMerges` and `MergeCandidate` for PR merges and branch deletion. |
| `@usine/github/plugin` | `PluginGitHub` and `GitHubFacts` for registry-scoped plugin access. |
| `@usine/github/polling` | `GitHubPolling` change detection, GraphQL snapshots, and `PollCursor`. |
| `@usine/github/rest` | `GitHubRest` authenticated client restricted to `https://api.github.com/`. |

## Documentation

- [Quickstart](https://docs.usine.dev/get-started/quickstart/)
- [Use your GitHub login](https://docs.usine.dev/guides/use-your-github-login/)
- [Fix GitHub access](https://docs.usine.dev/guides/fix-github-access/)
- [Run lifecycle architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx)

## Contributing

From the [usine](https://github.com/basaltbytes/usine) monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/github
pnpm exec turbo run test --filter=@usine/github
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines and open issues at [basaltbytes/usine/issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

# @usine/github

Gives a usine factory one GitHub App identity. It signs App JWTs, finds the App's installation, reports registry repos that the installation doesn't cover, and mints two kinds of installation token:

- an installation-wide token for orchestrator polling and writes;
- a token for one repo, for a worker attempt.

Both tokens have a one-hour maximum lifetime. Expiry validation tolerates three minutes of clock skew and caps the local lease at one hour; expired tokens are rejected. Token values and the private key stay in Effect `Redacted` values.

Import `GitHubApp`, credentials, access results, and typed App errors from `@usine/github/github-app`. `/polling` provides `GitHubPolling` with its cursors, change-detection results, and payload snapshots, plus `RepositoryLabel` (declared in `@usine/core/label` and re-exported), `RepositoryLabelCatalog`, and `RepositoryLabelsNotModified` for label catalogs and conditional responses. Item and label writes use `/item-writer` and `/label-writer`, the App's own changes on an item come from `/item-history`, and local credential loading uses `/local-secrets`.

The 0.x APIs can change between minor releases.

## Set up the App

[Quickstart](https://docs.usine.dev/get-started/quickstart/) gives the steps under Connect a GitHub App: an App installable only on your account, with an active webhook for deliveries mode, with Contents, Issues, and Pull requests read and write, Checks and Metadata read-only, optionally Workflows read and write, Actions read-only for CI job logs or read and write for workflow reruns, and Commit statuses read-only for private CI comparisons, and **No access** for everything else, including Administration and all organization and account permissions.

GitHub grants Metadata read access automatically. Contents lets installation tokens use Git over HTTPS; Workflows lets write-access attempts push changes under `.github/workflows/`. If the installation withholds Workflows, tokens omit it and GitHub refuses any agent push that adds, changes, or deletes a workflow file. GitHub can also refuse a push that brings workflow changes into a branch, such as a merge of the base branch after a workflow changed there, so a fix or rebase run on such a branch fails until a person updates the branch. Installation checks report a missing required permission as `AppPermissionError`. User authorization isn't required. Install the App once, on the account that owns the managed repos, for every repo in `usine.yaml`; a factory expects one installation. GitHub's references are [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app) and [Choosing permissions for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app).

Store the App ID and private key in `<instance>/.usine/github-app.json` with mode `0600`, and keep `.usine/` in the instance repo's `.gitignore`:

```json
{
  "app_id": 123456,
  "private_key": "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n"
}
```

`USINE_GITHUB_APP_ID` and `USINE_GITHUB_PRIVATE_KEY` override the matching fields. If both are set, the loader doesn't read the file.

## Compose the services

The package root has no Node dependency. Supply an HTTP client and platform file and path layers at the edge:

```ts
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { InstanceDirectory } from "@usine/core/instance"
import { GitHubApp } from "@usine/github/github-app"
import { localSecretsLayer } from "@usine/github/local-secrets"
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"

const instance = InstanceDirectory.make("/path/to/instance")
const platformLayer = Layer.merge(NodeFileSystem.layer, NodePath.layer)
const credentialsLayer = localSecretsLayer(instance).pipe(
  Layer.provide(platformLayer),
)

export const githubLayer = GitHubApp.layer.pipe(
  Layer.provide(credentialsLayer),
  Layer.provide(FetchHttpClient.layer),
)
```

Operations without arguments are Effect values: use `yield* app.installation`, `yield* app.installationToken`, `yield* app.botAccount`, `yield* app.repositories`, or `yield* app.installationUrl`. These values run when yielded.

`GitHubApp.layer` imports the private key once, at build time, so a key that WebCrypto can't import fails composition with `AppAuthenticationError`, not the first request. Another credential source provides `GitHubCredentials` with `AppCredentials` whose key went through the `RedactedPrivateKey` schema.

`installation`, `installationToken`, and `projectAccess(registry)` share one lease: one installation discovery and installation-wide mint, reused until five minutes before expiry, so polling makes no App requests between renewals. `workerToken()` mints on every call, so each attempt gets its own token.

`botAccount` returns the App's bot account, `<slug>[bot]` and its user ID, which differs from the App ID. It reads `GET /users/<slug>[bot]` with the installation-wide token once per slug. Commits use the account's ID-based noreply address, `<id>+<slug>[bot]@users.noreply.github.com`.

Call `GitHubApp.projectAccess(registry)` before scheduling. Each result is a `CoveredProject`, with the repo ID for scoped minting, or a `ProjectNotInstalledError`. A missing repo doesn't block covered ones.

The other services sign their requests with `GitHubIdentity` from `/identity`, not `GitHubApp`. It returns the token for orchestrator requests, the account that usine's writes appear under, the access to each registry repo, a token for one attempt's repo, and whether usine can post check runs. `appIdentityLayer` from `/identity/app` provides it from `GitHubApp`, with attempt tokens from `workerToken` and the git user name `x-access-token`. It keeps the `CoveredProject` of each repo that an attempt used, reads the coverage again once on a miss before it fails with `RepositoryUnreachableError`, and forgets it when GitHub refuses a mint for the repo, so a repo removed from the installation is read again.

`personalIdentityLayer({ formerApps })` from `/identity/personal` acts as the account of a token from `PersonalToken`, without an App. `personalTokenLayer` reads `USINE_GITHUB_TOKEN` when it's set, and otherwise runs `gh auth token --hostname github.com` on every read, with a 10-second limit; its `ghVariable` names `GH_TOKEN` or `GITHUB_TOKEN` when gh prints that variable instead of its stored login, and messages then tell the operator to replace the variable. Building the identity reads `GET /user`; it fails with `GitHubTokenUnavailableError` for a token that GitHub rejects, a fine-grained token, which can't read check runs, or a token without the `repo` scope, and logs a warning for one without `workflow`. A token read after 60 seconds reads the token again: the same token gets a conditional request, which GitHub answers with 304 while the account is unchanged, and a new token gets a full read that checks its scopes. If the account changed, or GitHub or gh refuses, token reads fail; if GitHub or gh can't answer, token reads keep the token they have. Either way, the next check is 15 seconds later. A `gh auth token` run that fails without a reason (`gh-failed`) isn't a refusal for `isRefusal`. `repositoryAccess` reads `GET /repos/{owner}/{repo}` for each repo, four at a time, and reports a repo without push access, a 404, a SAML single sign-on refusal with GitHub's authorization link, or another 403. An attempt gets the same token, valid for 15 minutes, with the account's login as the git user name. Check runs are `unavailable`, since GitHub lets only Apps create them; the check runs of `formerApps` are still left out of CI states. Errors and logs never contain the token or gh's output. `pnpm test:integration:personal` checks the account, a repo's push access, and the 304 against GitHub with the operator's login; it runs only when `USINE_PERSONAL_IDENTITY_INTEGRATION_REPO` names a repo that the account can push to, and writes nothing.

Pass a `CoveredProject` and the attempt's loop permission level to `GitHubApp.workerToken`. If GitHub's response doesn't confirm that the token covers exactly that repo ID, it fails with `InvalidGitHubResponseError`. `WORKER_TOKEN_PERMISSIONS` lists each level's permissions: a `write` token includes `contents: write` and, when the installation grants it, `workflows: write`, so it can push code and workflow files. For a `write` token, `workerToken` reads the installation's permissions before each mint, so a later change to Workflows applies to the next token, including the hourly renewal inside a running attempt. A `read` token has `contents: read` and omits `workflows`, so it can't push, and keeps `pull_requests: write` and `issues: write` for reviews and comments.

## Diagnose App access

`GitHubAccessInspector` from `/diagnosis` checks what the App can reach. `inspect(registry)` reads `GET /app`, the App's installations and pending installation requests, the repositories of its only installation, the type of each registry owner, and up to 20 registry repositories that the installation doesn't list. It returns an `AccessReport` with the registry repositories that the installation covers and an `AccessProblem` for each reason it can't reach the others, such as `AppOwnedByOtherAccount` when a personal account owns the App and an organization owns the repository. A `401` or `404` on `GET /app` returns a report with `AppCredentialsRejected` instead of failing. Repository reads follow redirects, so a renamed repository is reported with its new name. The installation token requests only `metadata: read` and is reused until five minutes before it expires. Provide `GitHubAccessInspector.appLayer` with `GitHubCredentials` and an Effect HTTP client; it doesn't use `GitHubApp`.

`classifyAccess(registry, facts)` is the pure classification behind `inspect`. `accessProblemKey(problem)` is a stable key per problem and subject, and `problemRepositories(problem)` lists the registry repositories that a problem names.

`/account` exports `GitHubAccount`, `repositoryOwners(registry)`, and `readAccount(login, token)`, which reads `GET /users/{login}` and never fails: GitHub's 404 gives `Missing`, and any other failure gives `Unknown`.

## Poll repository changes

`GitHubPollingLayer` provides:

- `changes(repository, cursor)`: one conditional Issues REST request, returning changed issue and pull request numbers, the next ETag and watermark, and any rate-limit delay.
- `labels(repository)`: every page of the repo's label catalog, for board lane proposals.
- `itemLabels(repository, item)`: every current label on an issue or pull request through REST, with pagination and no snapshot or label-history reads.
- `baseRefHead(repository, baseRefName, known)`: the head commit of a base branch, from one conditional Git refs REST request with the ETag of `known`. A 304 returns `known` and costs no rate limit; a missing branch fails with a 404 `GitHubApiError`.
- `snapshot(repository, item)`: the issue or pull request payload through GraphQL, with its SHA-256 content hash. The stored payload keeps timestamps; the hash excludes timestamp fields at every level.
- `checkOpenIssues(repository, open)` compares issue numbers and stored update times with GitHub in batches of up to 50. It returns missing numbers in `missing` and issues that closed, have a newer update time, or lack a stored update time in `changed`.

Snapshots expose `labelEvents[labelName]` for each current label with available history:
`actor.login`, `actor.type` (such as `Bot` or `User`), and `createdAt`. App actors use
the App slug without `[bot]`; deleted actors are null. Missing history has no map
entry. The initial GraphQL query reads the last 100 label additions. Polling reads
older pages until it finds the current labels, with a ten-page limit. At that limit,
the snapshot keeps the events found and omits labels whose history is unavailable.
Older stored payloads decode with an empty map. Actor changes affect the content
hash; timestamp-only changes do not.

Polling REST reads and GraphQL queries retry HTTP 502, 503, and 504 responses and GraphQL server errors up to twice. Delays are approximately one and three seconds, with 20% jitter. Each retry logs a warning with the operation, error tag, retry number, and delay. HTTP failures also include the response status. Other HTTP errors and invalid payloads return immediately; rate-limit responses retain their existing backoff.

GraphQL `NOT_FOUND` errors leave null fields for decoding and do not prevent retries of server errors in the same response. Permission and validation errors fail immediately, including in mixed responses.

Change detection separates `nextPollAt`, the earliest next conditional poll, from `backoffUntil`, a delay from `Retry-After` or rate-limit pressure. Self-write hints can fetch a snapshot within the poll interval while respecting backoff.

The REST cursor overlaps its watermark by five seconds. Repeated items are expected; the engine's event ledger deduplicates. Provide `GitHubPollingLayer` with `GitHubIdentity`, an Effect HTTP client, and `Digest` from `effect/crypto`.

`GitHubIssueWriter.create(repository, input)` in `@usine/github/issue-writer` posts a title, body, and initial labels with the instance’s GitHub identity. It returns an issue payload for the board. The GitHub source fetches label history when it evaluates loops.

`GitHubItemWriter.updateLabels(repository, item, mutation)` adds the destination lane's labels and removes only labels that lanes own. It never replaces an item's whole label set or deletes label definitions, so unrelated and concurrent labels survive stale or truncated projections.

`GitHubItemHistory.appChanges(repository, item, since, actor)` (`/item-history`) reads an issue or pull request timeline through GraphQL from `since`, and returns the supplied bot's changes, oldest first: `LabelAdded`, `LabelRemoved`, `Commented`, and `Reviewed` (a submitted review with its state). Each change has GitHub's time; a label has its current name, color, and description, and comments and reviews have their URL. Other users and bots are left out. Pass the worker's `BotLogin`, including `[bot]`; the reader matches GraphQL's `Bot` actor after removing that REST suffix. The caller selects the writer, so exe.dev attempts can use their integration bot while local, SSH, provisioned, and Cloudflare attempts use the instance App. It reads up to ten pages of 100 items and fails with `GitHubTimelineTooLongError` rather than return part of a longer timeline; GitHub returns the same timeline again, so a retry can't help. An item the repo no longer has fails with `GitHubItemNotFoundError`.

`GitHubLabelWriter.create(repository, label)` creates a label through `POST /repos/{owner}/{repo}/labels` with the installation-wide token. Color and description are optional. The orchestrator owns reconciliation, so this service only creates.

The item writer, item history, and label writer each need `GitHubIdentity` and an Effect HTTP client.

## Real-App integration test

Run the opt-in test against a disposable issue in a repo the App covers:

```sh
export USINE_GITHUB_INTEGRATION_INSTANCE_DIRECTORY=/path/to/instance
export USINE_GITHUB_INTEGRATION_REPO=owner/repo
export USINE_GITHUB_INTEGRATION_ISSUE_NUMBER=123
export 'USINE_GITHUB_INTEGRATION_BOT_LOGIN=your-app-slug[bot]'
pnpm --filter @usine/github test:integration
```

It mints both token kinds, posts an issue comment with the repo token, checks the author against `<app>[bot]`, and deletes the comment at cleanup. `@usine/orchestrator` has a separate live polling test that creates and applies a repo label.

`GitHubApp.repositories` lists the repository names accessible to the GitHub App installation, following every page. Configuration pickers can compare these names with the registry before offering a repository to add.

## Webhook delivery summaries

`GitHubApp.deliveries(after)` uses the App JWT to read new summaries from `GET /app/hook/deliveries`. Pass the last recorded `WebhookDeliveryId`, or `Option.none()` on the first read. Each `WebhookDelivery` contains its ID, event, and optional repository ID. `WebhookDeliveryId` is a branded decimal string that preserves 64-bit IDs exactly; construct it with `WebhookDeliveryId.make("3851199271760044123")` and compare IDs with `BigInt`. Summary decoding reads the original JSON number token through the standard JSON reviver source context, supported by Node 22 and newer. The adapter follows pagination until it reaches the recorded ID, the end of the log, or ten pages. It fetches no delivery payloads.

Enable the App webhook to record deliveries. A delivery with a failed HTTP status can still request a refresh; no reachable webhook endpoint is needed for deliveries mode.

`GitHubApp.configureWebhook(url)` uses the App JWT to PATCH `/app/hook/config` with the full delivery URL and JSON content type. It preserves the App's webhook secret, active flag, and subscribed events. Enable the webhook in the App settings before using endpoint mode.

## The client that plugins borrow

`@usine/github/plugin` declares `PluginGitHub`, the GitHub client that the usine server lends to a plugin that lists `github` in its manifest's `uses`. It sends requests as the instance's identity and never returns its token. `polling`, `items` and `labels` are the methods of `GitHubPolling`, `GitHubItemWriter` and `GitHubLabelWriter`; each fails with `RepositoryNotRegisteredError`, and sends nothing, for a repository outside the instance's registry. `rest(repository, request)` sends a request whose URL is a path under `https://api.github.com/repos/<owner>/<name>/`, and refuses an absolute URL or a path that leaves that root. `app` is `None` with a personal identity; with the App, `app.deliveries(after)` returns the deliveries that name a registered repository as `RepositoryDelivery` values, with `newest`, the ID to pass as the next `after`. `awaitBackoff` waits for the instance's GitHub backoff, which a rate limit of any request moves, and `defer` moves it to a deadline that an answer carries. A plugin's settings check reads `GitHubFacts`, the kind of the identity that the configuration being checked sets.

`GitHubRest` from `/rest` sends a REST request under `https://api.github.com/` with the identity's token. It returns every response except a rate limit, which fails with `GitHubRateLimitError`. `GitHubRest.layer` needs `GitHubIdentity` and an Effect HTTP client.

## Report a repository's failed reads

`@usine/github/item` exports `GitHubItemNumber`, `GitHubItemKey`, and `gitHubItemKey`. GitHub issues and pull requests share a number space within each repository.

`@usine/github/items` holds the formats that the core and the `github` plugin share for the items they store: the stream names `github.issue` and `github.pr`, `gitHubSettledAt`, `needsCiFix`, `payloadLabels` of an item's payload, `gitHubApprovalNotes` (who set each label, and the label that an approval condition reads), and the code and data of `github.label_not_created`. `@usine/github/failure` classifies a failed request: `isAccessRefusal`, `isTokenUnavailable`, `failureStatus` and `failureLogFields`.

`@usine/github/failure-streaks` holds the rule that decides when a repository's failed reads are reported. `advance(streaks, watched, outcomes)` takes one outcome per watched repository: `Polled`, `Failed`, `RateLimited` or `Skipped`. A GitHub failure (`GitHubApiError` or `InvalidGitHubResponseError`) is reported from the third observation in a row with one, and any other failure at once. A rate-limited or skipped observation keeps the streak, and a repository that is no longer watched loses it. It returns the next streaks, the failures to report, and a decision per repository for the logs (`decisionLogFields`). Each caller keeps its own streaks: the GitHub plugin for its polls, and the core for its CI reconciles.

## Setup credentials

`GitHubApp.installationUrl` returns the App's installation page, including before its first installation. It reads the authenticated App metadata and uses the same typed errors as other App requests.

`@usine/github/local-secrets` accepts optional `client_id`, `client_secret`, and `webhook_secret` fields alongside `app_id` and `private_key`. `loadLocalSecrets` returns `None` for an absent file and rejects invalid contents or permissions. `writeLocalSecrets` atomically replaces the runtime file with mode 0600; credential values remain redacted in memory. Legacy files with only the App ID and private key continue to load.

## CI checks

`GitHubChecks` from `/checks` reads the source branch head, the PR's state, and its aggregate check state. The snapshot's `pullRequestState` field is `open`, `closed`, or `merged`. When the PR head lags behind its branch, the snapshot reports the branch head as pending and logs both SHAs. When the branch is deleted or its target is null, the snapshot uses the PR head. Checks and mergeability apply once the PR head matches its branch. When checks are absent and GitHub reports `CONFLICTING`, the snapshot state is `conflict`. Missing checks otherwise stay pending, including while mergeability is `UNKNOWN`. Failure diagnostics include failed check and step names and up to 12,000 characters from four Actions jobs. The excerpt reads numbered step files when available, or separates the archive's combined job log with step timestamps and matching runner headers. It keeps context around failure markers plus each failed step's final output. When combined step boundaries are ambiguous, diagnostics use the check output. Legacy commit statuses provide their context and description. `CheckFailureEvidence.checks` holds a `FailedCheck` for each failed check run or commit status; `actionsJob` holds the `ActionsJobRef` (workflow run ID and job ID) of an Actions job, parsed from the check run's details URL. `failures` reads commit statuses only when no check run failed; `failedStatuses` reads them regardless. For commit statuses, `FailedCheck.commitStatus` distinguishes `failure` from `error`. Grant the App **Actions: read-only** to read job logs. Without this optional permission, diagnostics use the check output. CI REST reads, including check runs, commit statuses, job metadata, and log archives, use the same bounded retry policy as polling reads. Rate limits propagate to the caller's polling backoff. `GitHubChecks.layer` needs `GitHubIdentity` and an Effect HTTP client.

`ItemLabelMutation.add` and `remove` can each be empty. Removal-only actions send no additions request, and repeated removals ignore missing labels.

## Merges

Only `src/merge.ts` calls the GitHub merge and branch deletion endpoints. The static CI job and `pnpm gate` run `scripts/ci/github-writes.mjs` to check package and server sources for those paths.

`GitHubMerges` from `/merge` merges pull requests with the installation token, which needs **Contents** and **Pull requests: read and write**. `candidate(repository, pullRequest)` reads, in one GraphQL request, the pull request's state, draft flag, head branch and commit, whether the head is in another repository, its mergeability, its combined check state without the App's own check runs (`none` before any other check reports), computed as for the CI wait, the merge methods that the repository allows, and whether GitHub deletes a merged branch. `merge(repository, pullRequest, head, method)` merges only while the head is `head` and returns the merge commit; GitHub's refusal, such as a moved head or a branch protection rule, fails with `GitHubMergeRefusedError` and GitHub's reason. `deleteBranch(repository, branch, head)` deletes the branch only while its tip is `head`, and returns `false`, keeping the branch, when it no longer exists, moved, is the default branch, is protected, or is the base of an open pull request.

## Schema contracts

GitHub response records and errors use nominal Schema brands. Use their schema constructors for typed values, and decode external responses with `Schema.decodeUnknownEffect`.

Run `pnpm --filter @usine/github check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

`GitHubChecks.prepareRerun` reads the run, identifies pull request and default branch runs, and returns the facts and an effect that submits the rerun. The monitor submits it only when `rerunEligibility` accepts the run. GitHub's `run_attempt` limits each run to the original attempt plus two reruns. Only the shared App token requests the optional `actions: write` permission. Without the grant, reruns fail with `AppPermissionError`.

## CI failure evidence

`GitHubChecks.failedCheckNames(repository, head)` returns the names of the latest check runs with conclusion `failure` on a commit. It excludes running checks and usine's own checks.

`GitHubChecks.workflowRuns(repository, head)` returns a `HeadWorkflowRunState`. Its `failed` field holds a `FailedWorkflowRun` with the ID, workflow name, conclusion, and link of each workflow run on the head that concluded `failure` or `cancelled`. Its `running` field holds a `RunningWorkflowRun` with the ID, workflow name, status, and link of each workflow run on the head that hasn't concluded, which can last after its last created job finished or stay queued when Actions stalls. On both, `jobs` holds a `WorkflowJob` for each job of the run's latest attempt, with its job ID, name, status, and conclusion; `failed` reports whether that conclusion is a failure, and `canceled` whether GitHub canceled the job, which `failed` excludes. In a run with a failed job beside a canceled or unfinished one, `needs` holds the IDs of the jobs that the job needs, and `failedOnNeeds` reports whether each failed step of the job checks the results of those jobs. A step checks them if its `run`, `env`, or `with` reads `needs.<job>.result`, `needs.*.result`, or `toJSON(needs)`, or if it only prints messages and exits with an error under a step or job `if` that reads them. The adapter reads both from the workflow file at the head, which requires **Contents: read-only**, and matches the jobs and steps to it by name. `needs` is empty and `failedOnNeeds` is `false` if the file is unreadable, if the job name matches no definition or several, if several jobs match a definition without a matrix or a reusable workflow, and for the jobs inside a reusable workflow. A run whose jobs Actions never created has no jobs. The adapter doesn't decide whether a run ran in full; `CiMonitor` does. It considers only the latest run of each workflow and event, so a run that a newer run of the same workflow replaced doesn't count. Reading workflow runs on a private repository requires **Actions: read-only**.

`GitHubChecks.all(repository, head)` returns a `CommitCheck` for each latest check run on a commit and then for each commit status, failures first, without usine's own checks. When GitHub refuses the commit statuses, it logs a warning and returns the check runs alone.

`GitHubChecks.unfinishedChecks(repository, head)` returns an `UnfinishedCheck` for every check run on the head that hasn't completed and every pending commit status, with no duration history. Its `actionsJob` holds the `ActionsJobRef` of an Actions job, as on `FailedCheck`. Reading commit statuses on a private repository requires **Commit statuses: read-only**. Setup requests this optional permission. When the installation grants read or write access, the shared token requests `statuses: read`. Worker tokens omit it. Without it, `unfinishedChecks` logs a warning and returns the check runs alone, and `failedStatuses` fails with a `GitHubApiError` refusal.

`GitHubChecks.pendingDetails(repository, head, historyDeadline)` returns a `PendingCheckReport`. Its `checks` field holds up to ten `PendingCheck` records with names, statuses, start times, elapsed milliseconds, and previous successful duration milliseconds, running jobs first. Its `omitted` field counts the pending checks after the first ten. Times and durations use `Option` when unavailable; the orchestrator formats the report for timeout diagnostics. When no check run on the head is pending, the report lists the head's pending legacy commit statuses instead, with status `pending`. For each running Actions job, it compares the job with the same name in the latest successful run of the same workflow and event. Duration history requires **Actions: read-only**. History reads stop at `historyDeadline` or at the first rate limit, and the report keeps the durations read before then. A job without a history read keeps its status and elapsed time.

`GitHubChecks` reads the pull request head and aggregate check state. For failed Actions jobs, it extracts bounded failed-step logs from the run-attempt archive. If the archive is unavailable or lacks the failed step, it reads the completed job's plain log, including when other matrix jobs are running. Rate limits defer polling; unavailable job logs use the check output.

## Pull request files

`GitHubFiles` from `/files` reads changed files with the installation token, bounded transient retries, and typed rate-limit errors. `read(repository, item, selection)` accepts `PullRequestFilesQuery` or `CommitRangeFilesQuery`, each with `base` and `head` commit SHAs. The two queries and `FileChanges` are declared in `@usine/core/files`. Import these models, their schemas, and `PullRequestFilesChangedError` from `/file-changes`, which re-exports them, which has no service or layer; `/files` exports only `GitHubFiles`. `FileChangesQuery` encodes its discriminator as `scope` for HTTP queries. Attempt comparisons use the recorded checkout base and pushed head.

PR reads follow up to 30 pages of 100 files and verify the selected head and base before and after pagination. Comparisons report GitHub's 300-file limit. GitHub provides no comparison file total, so exactly 300 files is conservatively flagged as truncated. A stale PR selection or a PR that changes during pagination fails with `PullRequestFilesChangedError`. When GitHub answers 404, `read` checks `GitHubIdentity.repositoryAccess` and fails with `RepositoryUnreachableError` if the identity can't use the repository; if that check fails, it logs a warning and returns the original 404 error. Missing patches use `kind: "omitted"`; incomplete text patches have `truncated: true`. Paths identify test and generated files. Concurrent reads of the same repository, PR, and commit selection share one set of GitHub requests. Successful responses are cached by that selection without expiration, in a shared cache with a 64 MiB budget, measured as the UTF-16 size of file paths and patch text. When a new response doesn't fit, the least recently read responses are evicted. A response larger than the whole budget is returned without caching. Failures are retried on the next read. `GitHubFiles.layer` requires `GitHubIdentity` and an Effect HTTP client.

## Blobs

`GitHubBlobs` from `/blobs` reads the text of a blob by repository and SHA from GitHub's Git blobs endpoint, in its raw form, with the installation token. `read(repository, sha)` fails with `BlobNotFoundError` when GitHub answers 404, `BlobTooLargeError` for a blob over `BLOB_BYTES` (8 MiB), and `BlobNotTextError` for one that isn't valid UTF-8. A rate-limited answer fails with `GitHubRateLimitError` without a retry; server errors get the bounded transient retry. At most 4 blob requests are in flight, and concurrent reads of one blob share a request. A blob never changes, so `GitHubBlobs.layer({ directory, cacheBytes })` keeps each text in a file under `directory`, by repository and SHA, and a cached blob makes no GitHub request. The cache evicts the least recently read blobs beyond `cacheBytes` (256 MB by default), and a file's modification time keeps the read order across restarts. A failed disk read or write is logged and reads from GitHub. The layer requires `GitHubIdentity`, an Effect HTTP client, and platform file and path layers.

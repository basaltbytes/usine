# @usine/github

## 0.9.0

### Minor Changes

- 3b170af: usine keeps a log of what the factory does: runs and their attempts, checks, label changes, board moves, issues and pull requests, and loop pauses, each with who caused it. `GET /api/activity` reads it page by page, with filters for the category, project, item, run, and failures, and MCP clients and the supervisor get it as the `activity` tool. An entry is kept for 90 days, and an upgrade fills the log from the runs, approvals, board moves, and merges that the database already has. The change stream announces each entry with the new kind `activity-entry`; a client built before it treats the kind as unknown and reads everything again. `GET /api/projects/:project/checks/:repository/:head` reads the single checks of a commit from GitHub. `@usine/core/activity`, `@usine/engine/activity`, and `@usine/api/activity` are new, `ItemActivity` in `@usine/engine/item-projection` turns the change of an item into entries, `BoardMoveRecord` has `movedBy`, `writer`, and `answer`, `BoardMoves.record` returns the ID of the move for the new `BoardMoves.answer`, which also adds the entry of an accepted move, `LoopLabelRecord` has `state`, and `GitHubChecks` has `all`.
- 38a8040: A CI attempt whose jobs GitHub canceled, such as one that a watchdog canceled or whose job reached its time limit, is no longer recorded as a CI failure. The run starts no fix, spends no cycle, and waits for a rerun until the CI timeout. When the rerun passes, usine applies the completion labels. Without a rerun, the run needs attention, but statistics don't count it as an agent failure. A run's only failed job counts as a gate job, which starts no fix, if the workflow file lists a canceled or unfinished job in its `needs`, directly or through skipped jobs. A green check rollup no longer applies the completion labels while a workflow run on the head has failed. `WorkflowJob` in `@usine/github/checks` has `canceled` and `needs`, and its `failed` excludes canceled jobs. Job IDs in `@usine/github/checks` have the brand `WorkflowJobId`, and run IDs `WorkflowRunId`. `CiIncomplete` has `canceled`, and `InfraFailure` has `ciCanceled`.
- 473b47b: `ItemProjectionReader.unsettled` and `TriggerIntake.unsettled` return item keys and stored payloads together. `GitHubPolling.checkOpenIssues` compares the stored update times with GitHub and reports changed and missing issues separately in one batched check.
- e474c90: A **Cycle budget exhausted** entry for a pull request shows, in the web UI and the desktop app, its added and removed lines at the first run of the cycle and now, how many times the added lines grew if they grew by more than half, and a link to the latest review. `CycleBudgetNeed` has these facts in `growth` and `latestReviewUrl`, and a source plugin can report them with the optional handler `pullRequest`.
- c095ea5: New `@usine/github/failure-streaks` subpath: the streak rule that decides when a repository's failed GitHub reads are reported. `advance` counts each repository's observations in a row with a GitHub failure and reports them from the third, reports any other failure at once, and keeps a streak through a rate-limited or skipped observation. It is generic over the failure type, so the GitHub plugin's polls and the core's CI reconciles each keep their own streaks.
- c095ea5: New `@usine/github/plugin` subpath: `PluginGitHub`, the GitHub client that the server lends to a plugin that lists `github` in `uses`, and `GitHubFacts`, the facts that the plugin's settings check reads. The client sends requests as the instance's identity and never returns its token. Each method that names a repository fails with `RepositoryNotRegisteredError`, without a request, for a repository outside the registry. `app.deliveries` returns the App's deliveries that name a registered repository as `RepositoryDelivery` values, with the newest ID of the read. New `@usine/github/rest` subpath: `GitHubRest` sends a REST request as the instance's identity.
- c095ea5: The `github` plugin's source uses only the plugin contract and the `github` host service: it reads its loops and repositories from its subscriptions, creates declared labels and keeps the label catalog in its cursor, and checks its settings, refusing webhooks with a personal identity at `webhooks.mode`. `@usine/github/items` and `@usine/github/failure` hold the item formats and failure helpers that the core and the plugin share, including `latestPollAt` and `failureGotToken`, the one rule for whether a failed request got the token, `RefreshHint.Item` names its stream, the supervisor starts a running plugin again when its settings change, and `@usine/orchestrator/label-reconciler` is removed.
- 905f42e: Every need on `/api/overview` arrives complete: `attention` is the key that a dismissal records, `projects` lists the projects that it affects among those the reader can read, and `notice` carries its code, data, severity, title, sentence, and the buttons that open its fix, so a client draws a need of any kind without its own copy. The server writes the text of each need kind, and a GitHub token entry, a GitHub access entry whose problem names no repository, and failing access checks affect every project, so for an instance admin every project shows that it needs you while one lasts. A project's status counts only the needs that the reader receives. `GET /api/github/access`, `POST /api/github/access/check`, and setup answer each access problem as `{ problem, notice }` (`AccessProblemEntry` in `@usine/api/github`). After a dismissal, Needs attention moves the entry at once and the project badges follow the next overview read. `FIX_GITHUB_ACCESS_GUIDE` moves from `@usine/github/diagnosis` to `@usine/core/github-identity`.
- b26993c: The notices of needs and of GitHub access problems render their titles and sentences from the core's catalog in `@usine/api/messages`, and their `data` is the data of the code's entry. An access problem's notice no longer dates the installation request or the suspension; its data no longer holds the problem's JSON, which the entry's `problem` keeps. `@usine/github/diagnosis` no longer has `accessProblemCopy` and `accessProblemText`; `@usine/orchestrator/operator` exports `accessProblemText` with `accessProblemNotice`. The plugin registry reads `coreNamespaces` from `@usine/api/messages`.
- 6ea04e5: Create a GitHub issue with its initial labels in one request through `GitHubIssueWriter`.
- db87691: Set `charge: false` on a successful loop outcome to refund its cycle. CI fixes qualify when every failed check run and commit status also fails on the base head. Setup requests optional read access to commit statuses for CI refunds on private repositories. Each loop can refund up to three runs per item between budget resets. The fix task names those checks and the base commit. Needs attention and the desk show refunded runs separately.
- 861d35a: Agents on Claude Code and Codex now load the repository's own configuration by default: instruction files, skills, and settings, and on Claude Code also hooks and MCP servers. Pull requests from forks are excluded. Set `settings.repository_trust` to `none` to get the earlier behavior, or to `all` to include forks. `if` conditions and prompts on `github.pr` can read `item.isCrossRepository`, and the `pullRequest` handler of a source plugin must return `origin`.
- 3f9b7bd: Project operators can rerun GitHub Actions workflows from **Needs attention**, `usine rerun-workflow`, or a supervisor permission request. The new `operator.rerunWorkflow` endpoint supports all jobs or failed jobs and their dependents. The GitHub App needs the optional `actions: write` permission. After incomplete CI passes on the same head, usine applies the recorded completion labels and resolves the failure.
- a9d333a: The run page and the run drawer have one short header: the issue's number and title, then the state with its time, what asks for the approval or why the run failed, the worker, the loop, and the model with the harness's icon. The rest is in a card on the state and in the **More actions** menu, where **Cancel run** asks once more in place. The sidebar of the web app has a **Running** group with what waits for you and the runs in progress, each with a card that shows the tool call in progress. Codex has the OpenAI mark. For API clients, `approvalReason` of a run and of `ApprovalNeed` is replaced by `approvalDecision`, an `ApprovalDecision` of `@usine/core/run/approval` with the condition, what decided it, and who set each label; runs opened before the upgrade have `null`. `RunningAttemptView` has `currentCall`, and `ApprovalNeed`, `RunFailureNeed`, `BackgroundWaitNeed`, and `CycleBudgetNeed` have `brain`, `worker`, and `startedAt`, with `outOfMemory` on a failure. A plugin's `approval` handler returns `labels` and `askLabel` in place of `notes`, and `required` with a `basis`.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
- 50e4ee3: Instance admins can start supervisor turns from matching factory events and repository items. Rules start paused, use their saver's current access, and share an optional daily limit. New and upgraded instances have no rules by default.

### Patch Changes

- ef995b1: The HTTP contract that clients use is in the new package `@usine/api`, published at its own version, 0.1.0, which depends only on `@usine/core` and `effect`. `UsineApi` at its root is the whole instance API; `@usine/api/operator`, `/auth`, `/setup`, `/providers` and `/changes` hold the groups, and `/overview`, `/board`, `/task`, `/run`, `/transcript`, `/desk`, `/needs`, `/configuration`, `/statistics`, `/conversation`, `/workers`, `/upgrade` and `/github` hold the view schemas. `@usine/orchestrator/operator` no longer re-exports the view schemas, and `@usine/orchestrator/operator/http` keeps only server helpers. `@usine/core` adds `attention`, `checks`, `configuration`, `expression`, `trigger`, `files`, `pull-request` and `run/submission`, and takes the schemas that views embed from `@usine/config`, `@usine/engine`, `@usine/executor`, `@usine/agents`, `@usine/expression` and `@usine/github`, which re-export them. `ProviderStatus` and `ProviderLoginView` move from `@usine/gateway` to `@usine/api/providers`. The server answers the sign-in, setup and provider endpoints from their declared groups, so each answer is encoded with its declared schema. The wire JSON, cookies, redirects and the OpenAPI document are unchanged, with two differences in status on those endpoints: a request body over 4 MiB gets HTTP 413 with an empty body instead of HTTP 400 with an `AuthenticationError` body, and a body that doesn't decode gets HTTP 400 before the HTTP 409 and HTTP 503 checks, such as adding a member while the instance acts as a personal identity, or a setup or provider request while the server has no setup or provider service.
- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- 94fdae5: Schemas that a plugin names are now declared in `@usine/core` and re-exported from their former subpaths, so imports don't change: `Source` and `Environment` with its parts from `@usine/expression/expression-engine`, the submission results and `RevokeScope` from `@usine/engine/engine`, `CursorKey` from `@usine/engine/cursor`, `DeclaredLabel` and `GitHubLabelColor` from `@usine/config/label`, and `RepositoryLabel`, `RepositoryLabelName`, and `RepositoryLabelColor` from `@usine/github/polling`. `@usine/expression` now depends on `@usine/core`.
- f6f5d85: When your GitHub login can't read a repository in `usine.yaml`, the message in setup says how to correct a wrong name: edit `usine.yaml`, then run `usine config import .` in the instance folder.
- 391e708: Shorten and clarify field descriptions, status messages, setup messages, and empty states across the Settings and Setup screens in the web and desktop apps.
- 354dc56: When your GitHub login can't read a repository, the message in setup also gives the command for a folder from `create-usine`: `npm run usine -- config import .`.
- Updated dependencies [3b170af]
- Updated dependencies [ae9702f]
- Updated dependencies [ef995b1]
- Updated dependencies [4d9c518]
- Updated dependencies [7df6dae]
- Updated dependencies [905f42e]
- Updated dependencies [38a8040]
- Updated dependencies [5cf410b]
- Updated dependencies [1bc3ee2]
- Updated dependencies [b411dc8]
- Updated dependencies [67b375c]
- Updated dependencies [4d3a5c1]
- Updated dependencies [2102e22]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [0abd87c]
- Updated dependencies [e474c90]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [4c63f56]
- Updated dependencies [4dbdfbd]
- Updated dependencies [5c4e320]
- Updated dependencies [b8d63b9]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [9d93c9f]
- Updated dependencies [344afc0]
- Updated dependencies [905f42e]
- Updated dependencies [bb72fb4]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [586f618]
- Updated dependencies [56ce3d3]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [634ca4e]
- Updated dependencies [861d35a]
- Updated dependencies [3f9b7bd]
- Updated dependencies [5658c02]
- Updated dependencies [db87691]
- Updated dependencies [a9d333a]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [7555b53]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [52f73d9]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [b971c8c]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
- Updated dependencies [bec6fea]
  - @usine/core@0.11.0

## 0.8.0

### Minor Changes

- 8193e98: Creating another GitHub App is a supported action. In setup mode, **GitHub App can't be installed on** and **GitHub rejected the credentials of App** have **Create another App**, which asks for a confirmation, moves `.usine/github-app.json` to `.usine/github-app.replaced-<UTC time>.json` with mode `0600`, removes `.usine/github-app-setup`, and returns to **Connect GitHub** with **Create a GitHub App** selected and the organization filled in. For a stopped instance, `usine replace-github-app` does the same; it refuses while `usine up` runs in the folder, without a credential file, and while `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set. The access problem text names the command instead of the guide's manual steps, in setup, **Needs attention**, conversations, attempt failures, and `usine status`. The new setup endpoint is `POST /api/setup/replace-app`. In `@usine/orchestrator`, the `NoApp` setup state adds `replaced`. In `@usine/github`, `local-secrets` adds `setAsideLocalSecrets`.
- ce18ab3: `@usine/github/diagnosis` exports `GitHubAccessInspector`, which checks the GitHub App's credentials, its installations, and each registry repository, and returns an `AccessReport` with a typed `AccessProblem` for each reason that the App can't reach a repository, for example an App that a personal account owns for a repository in an organization. `accessProblemCopy` and `accessProblemText` give each problem's title, cause, and fix. `@usine/github/account` exports `GitHubAccount` and `readAccount`, which reads whether a login is a user or an organization on GitHub, or doesn't exist.
- 45edb23: The GitHub services now sign their requests with `GitHubIdentity` from `@usine/github/identity` instead of `GitHubApp`, which keeps its API. `appIdentityLayer` from `@usine/github/identity/app` provides the identity from `GitHubApp`. `personalIdentityLayer` from `@usine/github/identity/personal` provides one that acts as the account of a personal token, which `personalTokenLayer` reads from `USINE_GITHUB_TOKEN` or `gh auth token`. `GitHubError` adds `GitHubTokenUnavailableError` to `GitHubAppError`. In `@usine/orchestrator`, `runtimeLayer` takes a `RuntimeGitHub`, the identity and the App when there is one, as its third argument; `appRuntimeGitHub`, `gitHubAppLayer`, and `personalGitHubLayer` build it. `gitHubCredentialLayer` issues attempt tokens from the identity, and SSH and Cloudflare Workers fail with `GitHubAppRequiredError` without an App.
- ec70db4: A local instance can act on GitHub as your own account instead of a GitHub App: set `github.identity: personal` in the settings document and restart. usine reads the token of your `gh` login, or `USINE_GITHUB_TOKEN`, and configuration validation refuses the setting while a worker isn't local or webhook hints are on. With a personal identity, usine enrolls the token's account as an instance admin at startup; only that account signs in, with the one-time sign-in link, and keeps its admin access. Other members keep their records and role bindings for a switch back to a GitHub App, and their browser shows why they can't sign in, with a sign-out button. The first start with the App again removes the member and binding that the personal identity added. `usine status` shows a `github` line with the account and the token's source, and `GET /api/github` returns the same facts without the token. The guide "Use your GitHub login" describes what attempts can access and how to switch back. `GitHubIdentityKind` in `@usine/core/github-identity` replaces `IdentityKind` from `@usine/github/identity`. In `@usine/config`, `UsineConfig` has `github.identity`, and `personalIdentityRefusal` explains why a configuration can't use a personal identity. In `@usine/github`, `PersonalWriter.source` names where the token comes from. In `@usine/orchestrator`, a change to `github` needs a restart while workers run, the operator API has `GET /api/github` (`GitHubIdentityView`, `gitHubIdentityView`), and the configuration editor refuses binding changes that remove the instance admin access of `KeptAdministrator`.
- d97babd: Attempts can run with a personal GitHub identity, as the operator's own account, and every attempt's token stays out of its transcript. In `@usine/core`, `WriterAccount`, `WriterAccountId`, and `WriterLogin` (a bot login or a user's login) replace `BotAccount` and `BotUserId`, a RunSpec's `botLogin` accepts a user's login, and `hasAgentSignature` tells whether a comment ends with an agent's signature. In `@usine/executor`, `CredentialProvider.issue` takes the attempt's worker (`CredentialWorker`), `WorkerCredential.username` sets the user name that git and gh in the attempt use (`x-access-token` by default), `writerLoginFor` replaces `githubBotLogin`, `CheckoutRequest.writerLogin` replaces `botLogin`, supervisor sources fetch with a `SourceCredential`, and the executor replaces the attempt's tokens with `[REDACTED]` in transcript events and in the result before they are stored. A local worker keeps each attempt's credential under `.usine/credentials/`, and `usine up` removes the folders that a crash left. In `@usine/github`, `GitHubIdentity` has a `kind`, `PersonalWriter.account` is a `WriterAccount`, `readsActors` tells whether an expression reads label actors or authors, and `GitHubItemHistory.writerChanges` replaces `appChanges`: for a user's login, it counts only the comments and reviews that end with an agent's signature. In `@usine/orchestrator`, `gitHubCredentialLayer` gives a personal identity's token only to attempts on local workers; with a personal identity, approval conditions that read label actors or authors always require approval, a run's GitHub changes leave out the operator's own label changes and unsigned comments, and `RunDetailView.personalToken` names the token's account and the run's access. `PollingTriggers`, `ScheduleTriggers`, `CiMonitor`, `triggerConditionLayer`, and `engineItemChecksLayer` require `GitHubIdentity`.
- dd4bdc4: Setup opens on **Connect GitHub**, which offers **Use my GitHub login** next to **Create a GitHub App**. When every worker is local and usine can use the token of your `gh` login or `USINE_GITHUB_TOKEN`, setup selects your login and shows what it means: usine acts as your account, and agents can reach every repository you can. **Continue as** followed by your login checks that your account can push to each registry repository; it lists the repositories it can't use, with the reason and the fix, and saves nothing, or it saves `github.identity: personal`, makes your account the instance admin, and signs your browser in as that account. The option is off while a worker isn't local, and shows why usine can't use the token, with **Check again**, such as when `gh` isn't signed in. With `github.identity: personal`, `usine up` serves setup mode with that reason instead of stopping, and **Create a GitHub App instead** switches the instance back to the App. `POST /api/setup/identity` saves the choice before the runtime starts; only the setup session of the one-time sign-in link, the local admin token, or the token's own account can choose the personal identity, and only the setup session's browser gets a session as that account. In `@usine/orchestrator`, the `NoApp` setup state adds `personal` (`PersonalReady`, `PersonalUnavailable`, or `PersonalNotLocal`), the `PersonalReady` and `PersonalUnavailable` states are new, and `SetupIdentityOutcome` is the result of the choice. In `@usine/github`, `PersonalWriter.workflows` says whether the token has the `workflow` scope (`WorkflowAccess`).

### Patch Changes

- b3c4361: When GitHub refuses a request with HTTP 403 and an `X-GitHub-SSO` header, because the token isn't authorized for an organization's SAML single sign-on, the error message says so and includes GitHub's link to authorize the token, for example `GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https://github.com/orgs/acme/sso?authorization_request=… to authorize it; the link expires after one hour.` Poll failures, label failures, and attempt credential failures show this message instead of a bare 403. A rate limit on the same response is still reported as a rate limit.
- Updated dependencies [ec70db4]
- Updated dependencies [d97babd]
  - @usine/core@0.10.0

## 0.7.0

### Minor Changes

- 6676181: A project maintainer can merge a task's pull request from its task page with **Merge**, which sends the head that the page shows and confirms the pull request, the merge method, and the head's short SHA. usine refuses the merge, and the button says why, when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head hasn't passed (usine's own check runs, such as a walkthrough, don't count), or a run of the task is queued or running. A project's `release_branches` lists the head branch patterns that usine never merges, and a repository's `merge_method` names the method, else usine uses squash when the repository allows it, else merge, else rebase. The task's history lists each merge, and usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request. The operator API adds `mergePullRequest` and `mergeCheck` at `/api/projects/:owner/:repository/pulls/:item/merge`, which `usine mcp` serves as tools; a supervisor turn's merge is a permission request that only **Allow once** answers. `@usine/core` adds `@usine/core/merge`, `@usine/github` adds `GitHubMerges` at `@usine/github/merge`, `@usine/engine` stores merges in `usine_pull_request_merges` through `PullRequestMerges` at `@usine/engine/pull-request-merges`, and `@usine/orchestrator` adds `PullRequestMerger` and `TaskView.merges`.
- 15641bd: A pull request loop can set `check`, the name of a GitHub check run, such as `usine/walkthrough`, that usine posts on the head of the pull request that started each run: in progress once an attempt starts, success when the head has a stored output of the loop from this run or an earlier one, failure when the run closes without one, and cancelled when you cancel it. Each run has one check run, whose **Details** link opens the pull request's task page, and the loop form and the Flow drawer edit the name. The GitHub App now requests **Checks: read and write**, which an installation may withhold: runs then succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. CI waits leave out the check runs that the App posts, so they never hold or fail a wait. `@usine/core` adds `@usine/core/check-run`. In `@usine/engine`, `Submission` and `RunSnapshot` add `check`, `usine_trigger_events` adds the nullable `check_name` column, and `@usine/engine/run-checks` stores each run's check run in `usine_run_check_runs`. `@usine/github` adds `GitHubCheckWriter` at `@usine/github/check-writer`, `Installation` adds `checks`, and `tokenPermissions` takes the installation's grants. `@usine/orchestrator` adds `RunChecks` and `InstanceOrigin` at `@usine/orchestrator/run-checks`.
- 105f5eb: The **Walkthrough** tab loads a changed file when the reader opens its row, so a walkthrough built with `balade build --file-content none` can hold each file's hunks and blob SHAs instead of its content, and still offers context expansion. The operator API adds `projectBlob` at `GET /api/projects/:project/:repository/blobs/:sha`, which returns a blob's text to a member who can read the project. usine caches blobs under `.usine/blobs` in the instance directory, up to 256 MB, and answers 413 for a blob over 8 MiB, 415 for one that isn't UTF-8, and 503 with `Retry-After` when GitHub limits the request rate. `@usine/core` adds `BlobSha` to `@usine/core/repository`, `@usine/github` adds `GitHubBlobs` at `@usine/github/blobs`, and `@usine/orchestrator` adds the endpoint and its error statuses.

### Patch Changes

- Updated dependencies [6676181]
- Updated dependencies [15641bd]
- Updated dependencies [105f5eb]
  - @usine/core@0.9.0

## 0.6.0

### Minor Changes

- bfa02ef: A CI handoff that names a closed or merged pull request now fails as an agent failure with the new `PullRequestNotOpen` reason. A CI wait whose pull request is merged or closed before CI passes now ends at once, with no completion labels and no fix; before, a pending wait stayed pending until its timeout. A merged pull request ends the wait as passed. A pull request closed without a merge cancels the run with the new cancel reason `PullRequestClosed`, through the new `CiPullRequestClosed` resolution, so it isn't an agent failure. If CI on a merged pull request's head is already green, the wait passes and applies its completion labels. `CheckSnapshot` reports the pull request's state as `pullRequestState`, and reads a null branch target as the pull request's head instead of failing to decode.
  
  Harvesting compares the pull request's head repository with its base repository by ID, so a renamed repository verifies. A verified handoff also keeps the other pull requests that GitHub's commit-to-pull-request index lists at its head. A detached checkout whose head is only on `refs/pull/<n>/head` reads those pull requests by number instead of waiting on the index. A candidate branch or pull request whose read fails no longer hides another candidate's open pull request. GitHub reads now retry invalid output, like failed reads.
  
  Two new reasons separate failures that were all reported as `GitHubReadFailed`: `GitReadFailed` for a failed `git` read of the checkout or origin, and `VerificationTimedOut` for reads that take longer than 10 seconds. Both remain retryable infrastructure failures. `GitHubReadFailed` keeps the read's error as `cause`.
- 292f47d: Requires `effect` 4.1.7 instead of 4.0.6 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). `GitHubPolling.layer` requires `Digest` from `effect/crypto` instead of `Crypto`.
- 91a77fb: The GitHub App's **Workflows: read and write** permission is optional. An installation that withholds it no longer fails discovery, so polling, label updates, and webhook delivery polling run as usual, and attempt tokens with `permissions: write` omit `workflows`. GitHub then refuses any agent push that adds, changes, or deletes a file under `.github/workflows/`. GitHub can also refuse a push that brings workflow changes into a branch, such as a merge of the base branch after a workflow changed there, so a fix or rebase run on such a branch fails until a person updates the branch. An installation that grants the permission gets the same tokens as before. usine reads the installation's permissions before it mints each `write` token, so granting or removing Workflows later applies to the next token, including the hourly renewal inside a running attempt, without a restart; `read` tokens never include `workflows` and mint without that read. In `@usine/github/github-app`, `REQUIRED_REPOSITORY_PERMISSIONS` no longer lists `workflows`, `APP_REPOSITORY_PERMISSIONS` lists every permission the App requests, and `Installation.workflows` records whether the installation grants it.
- 2a76a52: Outcome label verification counts only the labels that an attempt's GitHub account added during that attempt, or that an earlier attempt of the same run added during that earlier attempt. Local, SSH, and Cloudflare workers write as the GitHub App's bot, which usine also uses for `on_green` labels, so a label added between two attempts no longer counts for the retry. A timeline of more than ten pages falls back to the current labels without a retry. Other responses that usine can't use, such as a body that fails partway through, are retried like transport failures. `GitHubItemHistory.appChanges` fails with the new `GitHubTimelineTooLongError` for a timeline of more than ten pages.
  
  `Attempt.workerKind` records the kind of the attempt's worker when it starts, and the check reads each attempt's GitHub account from it, so a later change to the worker's kind doesn't change the account. Older attempts have none and use their worker's configured kind. The SQLite store adds a nullable `worker_kind` column to `usine_attempts`. A `StepExecutor` lease (`WorkerLease`) has a required `kind`: the kind of the leased worker.
  
  `FailedAttemptView.report` is the final report that a failed attempt kept, set in run detail reads and null in run lists: the report that the completion check rejected, or the report that handed off to CI before CI failed, timed out, or ended incomplete. The run page and run drawer show it under **Final report**, after the failure.
- 2882f71: A CI wait no longer treats a partially created GitHub Actions run as green or as a failure for the fix loop. Before it applies completion labels or starts a fix, usine reads the latest run of each workflow on the recorded head. When a run concluded `failure` or `cancelled` with no failed job, such as a run whose jobs Actions never created, the wait ends in **Needs attention** as an infrastructure failure that names each run ID and link. usine applies no completion labels and starts no fix. A failed job or failed commit status on the head still starts the fix loop without waiting for other workflow runs, except a gate job that failed only because jobs it needs stayed queued. Before the CI deadline, CI that ran only in part keeps the wait pending while a check outside the concluded runs, such as a commit status, is still pending. If GitHub refuses the commit-status read, such as when the App lacks the optional **Commit statuses: read-only** permission, usine decides from the check runs alone. A job that fails while usine reads CI waits for the next poll. Otherwise, a workflow run that hasn't concluded keeps the wait pending, even after its last job finished and the checks read green, until the CI deadline. usine doesn't rerun workflows, so the App doesn't need **Actions: read and write**; rerun the named runs and apply the completion labels after the checks pass.
  
  `GitHubChecks.workflowRuns` from `@usine/github/checks` returns runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records and runs that haven't concluded as `RunningWorkflowRun` records. `GitHubChecks.unfinishedChecks` returns the check runs and commit statuses on a head that haven't completed as `UnfinishedCheck` records; when GitHub refuses the commit-status read, it returns the check runs alone, and `CiIncomplete` from `@usine/core/ci` is the CI resolution that settles the wait.
- 589ad7b: `GitHubChecks.pendingDetails` takes a `historyDeadline` and returns a `PendingCheckReport` instead of an array of `PendingCheck` records. The report lists running jobs before queued ones and counts in `omitted` the pending checks after the first ten. When no check run is pending, it lists the head's pending legacy commit statuses. Duration history reads stop at the deadline or at the first rate limit and keep the durations already read, so a slow history read no longer discards the job list. The baseline for a job's previous duration now comes from the latest successful run of the same workflow and event.
  
  The CI timeout diagnostic now reads "has been running for 31 min; its last successful run took 6 min" instead of quoting GitHub's `in_progress` status, states when a running job has no recorded start time, and says how many pending checks it leaves out. When the diagnostic read fails, its warning log includes the failed GitHub operation and message.
- 8b6a4b0: Run detail, the configuration, the desk, and pull request files fit in one MCP tool result by default. `GET /api/runs/:runId` returns the run's brief: its attempts with their outcomes and failures, the first 1,500 characters of its task prompt, result message, and newest report, and its duration and usage, without the event payload or the transcript. `X-Usine-View: full` returns the run detail with its transcript, and the transcript cursors of `GET /api/runs/:runId` need that header.
  
  `GET /api/runs/:runId/transcript`, the `runTranscript` tool, returns an attempt's transcript newest entry first, in pages that end before 20 KB of JSON and can end inside a long entry. `GET /api/runs/:runId/text/:part`, the `runText` tool, returns the task prompt, the result message, an attempt's report, or the event payload in pages.
  
  `GET /api/configuration` returns a summary of the configuration entities without prompts, personas, lanes, or preflight results, and `X-Usine-View: full` returns the configuration editor's view. `GET /api/desk` returns the running attempts, stalled items, and recent runs that fit 20 KB of JSON, and `omitted` counts the rest. A pull request files read returns the files from `offset` that fit 20 KB of JSON, with `total` and `nextOffset`, and cuts a single patch that is larger than a page. `X-Usine-View: full` returns every desk entry and every file. A page of configuration revisions ends before 20 KB of JSON.
- c7f39bc: A CI wait now tells a stalled or incomplete GitHub Actions run apart from red CI, and explains how to recover. At the CI deadline, usine reads the workflow runs on the recorded head even while the checks are pending. If GitHub Actions left a run `queued` or `in_progress`, the timeout message says that Actions didn't finish it and names the run with its ID and link. It tells you to push a commit or to rerun the run once GitHub allows it. A gate job that failed only because jobs it needs stayed queued is incomplete CI, not a failure: the wait ends in **Needs attention** as an infrastructure failure that names the run and the jobs that didn't finish, and it starts no fix. While that run is still going, the wait stays pending, because the queued jobs can still start. usine matches that job by its Actions job ID, so a failed job with the same name in another workflow run, or a failed commit status on the head, still starts the fix loop. A failed job from an earlier attempt of a rerun that is still going keeps the wait pending. When a run is still going or checks are still pending at the deadline, the message also lists the pending jobs with their running times. A run that ran only in part waits while another workflow run on the head is still going, so a later failure in that run still starts the fix loop. At the deadline, the message names every workflow run that didn't run or finish in full.
  
  A run whose CI wait ended this way offers **Apply CI labels** in **Needs attention**. After CI on the same head passes, with every workflow run concluded in full, the action applies the wait's completion labels and marks the failure resolved. While CI on the head hasn't passed, or after the pull request closed without a merge, it applies nothing and shows why. The operator API exposes it as `POST /api/runs/{runId}/apply-ci-labels`, which answers `409` with `CiNotPassedError` until CI passes. When GitHub refuses the workflow-run read, such as on a private repository without **Actions: read-only**, the check state decides alone, as it does during the wait.
  
  `RunState.Failed` from `@usine/core/run/state` keeps the wait's handoff as `unfinishedCi`, and `operatorActions` reports `canApplyCiLabels`. `GitHubChecks.workflowRuns` from `@usine/github/checks` reports the runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records in `failed`, and lists the jobs of each run's latest attempt as `WorkflowJob` records in `jobs`. `CheckFailureEvidence` now lists `checks` as `FailedCheck` records with their `ActionsJobRef`, and `GitHubChecks.failedStatuses` reads the failed commit statuses on a head. `CiMonitor.applyLabelsAfterGreen` applies the labels, and `RunView.canApplyCiLabels` and `RunFailureNeed.unfinishedCiAttemptId` from `@usine/orchestrator/operator` expose the action.
- 4a83af0: On the task page, **Retry** after a pull request's base or head changed refreshes the task first and then loads the PR's current changes, instead of repeating the stale selection. When every recorded attempt on a pull request pushed no new commits, the **Changes** panel says so instead of reporting that no attempt commits were recorded. Task detail's `attemptChanges` now includes those attempts with a `base` equal to their `head`.
  
  When GitHub answers 404 for a file read because the GitHub App installation doesn't cover the repository, `GET /api/projects/:project/pull-requests/:repository/:item/files` returns `503` with `ProjectNotInstalledError` and says that the App lost access, instead of reporting an unavailable comparison or force push. `GitHubFiles.read` fails with `ProjectNotInstalledError` in that case.
  
  The server cache for pull request files holds up to 64 MiB of file paths and patch text and evicts the least recently read responses first, so responses over 512 KiB are cached too. Concurrent reads of one selection share their GitHub requests.
  
  `@usine/github/files` exports only `GitHubFiles`. Import `ChangedFile`, `FileChanges`, `FileChangesQuery`, `PullRequestFilesQuery`, `CommitRangeFilesQuery`, and `PullRequestFilesChangedError` from `@usine/github/file-changes`.

### Patch Changes

- Updated dependencies [c99ca54]
- Updated dependencies [4289b0b]
- Updated dependencies [2cc7a34]
- Updated dependencies [f8f311c]
- Updated dependencies [2b3ac6b]
- Updated dependencies [095438d]
- Updated dependencies [6aa5e72]
- Updated dependencies [539349e]
- Updated dependencies [ef7e38b]
- Updated dependencies [fe7ceaa]
- Updated dependencies [beaf1bf]
- Updated dependencies [f898c14]
- Updated dependencies [bfa02ef]
- Updated dependencies [c8ea557]
- Updated dependencies [589ad7b]
- Updated dependencies [59274dc]
- Updated dependencies [e828b51]
- Updated dependencies [dead029]
- Updated dependencies [f600836]
- Updated dependencies [1195c25]
- Updated dependencies [34f71e5]
- Updated dependencies [dd2a806]
- Updated dependencies [d7e00bc]
- Updated dependencies [64afcbb]
- Updated dependencies [fd52df7]
- Updated dependencies [292f47d]
- Updated dependencies [e8003db]
- Updated dependencies [8b21328]
- Updated dependencies [650d14a]
- Updated dependencies [c0621d1]
- Updated dependencies [eb83984]
- Updated dependencies [cb70a0c]
- Updated dependencies [53d8927]
- Updated dependencies [c8241d7]
- Updated dependencies [93bb829]
- Updated dependencies [07b1f29]
- Updated dependencies [eb83984]
- Updated dependencies [2a76a52]
- Updated dependencies [360d371]
- Updated dependencies [2882f71]
- Updated dependencies [d10d1b2]
- Updated dependencies [1634d92]
- Updated dependencies [2d9ee2e]
- Updated dependencies [e740eff]
- Updated dependencies [c8a33e0]
- Updated dependencies [cfd02df]
- Updated dependencies [c60ec85]
- Updated dependencies [fa97db3]
- Updated dependencies [c7bd772]
- Updated dependencies [c7f39bc]
- Updated dependencies [324bfed]
- Updated dependencies [738c15c]
- Updated dependencies [1eddd3d]
- Updated dependencies [1b04776]
- Updated dependencies [7bc55d5]
- Updated dependencies [4aebd77]
- Updated dependencies [33bab87]
- Updated dependencies [ce404bf]
  - @usine/core@0.8.0

## 0.5.0

### Minor Changes

- e0cedc8: Classify pending CI deadlines as infrastructure failures and report running jobs with elapsed times and previous successful durations when available. Bound diagnostic reads so a stalled request cannot prevent timeout settlement.
- 6e60662: Brand Schema records and errors so TypeScript callers construct or decode validated values. Compose decoding with Effects and report invalid input through existing operation error channels. Keep formatting helpers pure and treat internal encoding failures as defects. Configuration and HTTP JSON formats remain unchanged.
- a1c0d36: Add durable CI waits for developer and fix loops. Agents can end after pushing, freeing their worker slot while usine observes checks on the recorded head. Green applies recorded labels, red starts a budgeted fix loop with failure diagnostics, and silent checks time out into Needs attention. The run page and board link to the waiting PR's checks.
- 8d28709: Expose operations without arguments as Effect values in engine, GitHub App, and attachment services. Run them with `yield* service.operation`. Backup operations require `FileSystem` and `Path` from the application's platform layer.
  
  Use schema-backed errors and schema predicates, preserve typed failures during selective recovery, and compose services in their owning scopes. Sandbox errors expose `sandbox` in TypeScript while preserving the JSON `name` field.
- 13bdef9: Store optional OAuth client and webhook credentials alongside the App signing key. Add atomic owner-only credential writes and an installation-page lookup that works before the App has an installation.
- 702692b: Refresh older open pull request payloads once to record comparison bases. Omit attempts without new commits, show checks and review decisions only for whole-PR comparisons, and keep file names readable on phones.
  
  Use `scope` for the file-selection query parameter. Return specific 404 errors for unavailable comparisons and 409 errors for stale PR selections. Bound cached file responses to 512 KiB per entry and 64 MiB of serialized payloads, document the conservative 300-file comparison limit, and export file-change models separately from the GitHub service.
- 81330c9: Show whole pull request and recorded attempt changes on task pages with collapsed file diffs, change counts, and CI and review state. Add a project-scoped files API and commit-based caching, with explicit reporting for missing and truncated GitHub patches.
  
  Keep recorded attempt changes available after failed or canceled CI waits, including when a later retry succeeds.
  
  Backfill older comparisons only when their producing attempt is identifiable, and let each attempt's completion replace an existing backfilled result.
  
  Classify generated files by path to avoid marking hand-written files whose patches mention generated-file markers.
- 0e34ec1: Add `outcome_labels` to require a GitHub verdict before an agent completion succeeds, with a fresh labels-only read and a visible failure when the verdict is missing. Retry failed verification reads twice; if verification remains unavailable, require operator attention without rerunning the agent.

### Patch Changes

- 7e39460: Retry transient GitHub polling responses, including CI check and log reads, up to twice with jittered backoff and warning logs. Report GitHub request failures in Needs attention after three consecutive failed repository poll cycles, including deferred snapshots and CI observations for repositories removed from configuration, and clear them after a successful cycle. Preserve failure counts and existing alerts while open-issue checks or label requests are rate-limited. Retry warnings include the operation and error tag, with the response status for HTTP failures.
- c396562: Include failed Actions step names, failure-marker context, and final output in CI fix prompts. Exclude post-job cleanup from failed command output.
- dbf14bb: Recognise GitHub server errors by their schema instead of an `instanceof` check.
- 9786f67: An attempt whose CI pull request can't be verified now fails with the reason in its message. A handed-off head that differs from the checkout, a pull request that origin doesn't have or that comes from another repository, and a branch that isn't at the pushed head are agent failures. A GitHub read that still fails is a retryable infrastructure failure.
  
  The pull request read during harvesting retries twice, on the same schedule as the GitHub polling reads, and logs the branch's commit on origin against the pull request's head on GitHub.
  
  A loop with a CI policy whose agent ends without a handoff now verifies the open pull request of the checkout's branch on origin and uses branches on origin at HEAD for detached checkouts. When only pull request refs match, it uses GitHub's commit-to-pull-request index. An unchanged detached checkout from a branch or tag revision fails as an agent failure instead of waiting on an unrelated pull request.
  
  For a detached fixed-commit checkout, indexed pull requests from a fork now fail with `RepositoryMismatch`. When an origin branch matches the detached HEAD but has no open pull request, verification fails with `PullRequestNotFound` even if a matching pull request ref is also on origin. The commit index is queried only when no origin branch matches.
  
  A plain success whose GitHub or git verification read fails now records an `InfraFailure` instead of an `AgentFailure`. This includes persistent authorization failures such as HTTP 403, so the attempt can run up to three times. A local branch pushed under a different remote name fails with `BranchNotAtHead`; an explicit handoff verifies the pull request's source branch independently of the local branch name.
- 9132a5b: Read completed Actions job logs when the run archive is unavailable, preserving failed-step evidence while other matrix jobs are running.
- f0f018d: Keep polling a repository when GitHub returns a server error for one item's snapshot: log a warning, commit the other items and the poll cursor, and fetch that item again in the next poll. A cycle budget reset now fetches only its item instead of polling the whole repository from scratch.
- 5796627: Verify explicit CI handoffs against the pushed origin branch when GitHub's pull request head is stale. Keep CI pending until the PR head catches up, and classify unverified handoffs as retryable infrastructure failures.
- 1d5414f: Route a pull request with merge conflicts and no checks to the configured CI fix loop. The fix task includes conflict resolution instructions and inherits pending completion actions. Unknown mergeability keeps the CI wait pending.
- 8412ddc: Use Effect services for platform operations and deterministic service keys. Report worker JSON encoding failures as defects and preserve synchronous formatting and validation boundaries. Gateway composition supplies Crypto for auth-file names. Check all configured Effect diagnostics directly with the patched compiler.
- 765be2e: Request Workflows write permission for write-access attempts so they can push changes under `.github/workflows/`. The GitHub App setup requests the permission, and installation checks report a missing grant. Existing App installations must accept the permission update. Read-access tokens continue to omit Workflows.
- Updated dependencies [6a1cf79]
- Updated dependencies [e0cedc8]
- Updated dependencies [6e60662]
- Updated dependencies [01467e3]
- Updated dependencies [a1c0d36]
- Updated dependencies [e007d09]
- Updated dependencies [9290433]
- Updated dependencies [1c981c9]
- Updated dependencies [82b55aa]
- Updated dependencies [9786f67]
- Updated dependencies [7e5bb5b]
- Updated dependencies [d740598]
- Updated dependencies [bb96f16]
- Updated dependencies [4f87593]
- Updated dependencies [77ede43]
- Updated dependencies [6316707]
- Updated dependencies [5796627]
- Updated dependencies [4d60236]
- Updated dependencies [9476883]
- Updated dependencies [10154eb]
- Updated dependencies [7c58461]
- Updated dependencies [1948b10]
- Updated dependencies [9cf0b5e]
- Updated dependencies [9e30c8c]
- Updated dependencies [69ba086]
- Updated dependencies [8412ddc]
- Updated dependencies [d0900a3]
- Updated dependencies [81330c9]
- Updated dependencies [0e34ec1]
- Updated dependencies [d0900a3]
  - @usine/core@0.7.0

## 0.4.0

### Minor Changes

- fdecd7e: Add schema validation for configuration form drafts and API endpoints for supported harnesses, efforts, installation repositories, and live repository labels.
- e59f7b8: Add `GitHubApp.configureWebhook(url)` to configure the App webhook delivery URL and JSON content type with App JWT authentication.
- 4144c5f: Preserve GitHub's 64-bit webhook delivery IDs when decoding summaries, filtering newer deliveries, and saving cursors. `WebhookDeliveryId` now accepts decimal strings instead of numbers; compare IDs with `BigInt`. Existing numeric cursors reset once and subsequent polls store exact strings.
- 1c1e516: Expose the latest label-addition actor and time for current issue and pull request labels through `item.labelEvents`. Loop conditions can use this history to select App-set labels for approval.
- 5e4644e: Add webhook deliveries mode to refresh managed repositories about every 10 seconds using GitHub App delivery summaries. Persist the delivery cursor across restarts, preserve the normal polling cadence, and show the last received hint in Settings.

### Patch Changes

- d64b7c3: Document public API credentials, token scopes, polling results, item history, and service operations in TSDoc.
- 8e49188: Show exe.dev attempts' GitHub label changes, comments, and reviews in the run reader. Match each attempt against its worker's bot identity and preserve operator board moves under the instance App.
  
  Recompute cached attribution when the configured worker identities change, including workers used by overlapping attempts.
  
  `GitHubItemHistory.appChanges` now requires the writer's `BotLogin` as its fourth argument, and `Operator.githubChanges` takes the current instance before the run ID. Removed workers have unknown writers, so the reader logs and omits their agent changes. exe.dev VMs share an integration bot; another VM's writes in the same attempt window can be attributed to the attempt.
- Updated dependencies [d1fd769]
- Updated dependencies [6541e90]
- Updated dependencies [6d7f66f]
- Updated dependencies [7bf348a]
- Updated dependencies [a22dc8e]
- Updated dependencies [56d4c04]
- Updated dependencies [f54b3bd]
- Updated dependencies [0f4d653]
- Updated dependencies [52c76fa]
- Updated dependencies [460d50b]
- Updated dependencies [4f37e20]
  - @usine/core@0.6.0

## 0.3.0

### Minor Changes

- 9c7ea97: Requires `effect` 4.0.6 instead of 4.0.0-rc.111 ([#494](https://github.com/basaltbytes/usine/issues/494)).
- dfd0936: Polling fetches an open pull request again only when change detection reports it, its base branch head moved or can't be read, or its `mergeable` is `UNKNOWN`, instead of on every poll. Each poll reads each base branch head with one conditional request. `GitHubPolling` adds `baseRefHead`, `@usine/github/polling` exports `BaseRefName` and `BaseRefHead`, and `PullRequestPayload.baseRefName` is a `BaseRefName`.

### Patch Changes

- 1f7b315: Change the license from MIT to AGPL-3.0-only. Versions published before this one stay under MIT.
- d819599: Attempts commit as the GitHub App's bot account on every worker kind. Before, a local worker's commits took the identity in the operator's global git config, unless the agent passed one itself.
  
  `@usine/core/worker` adds `BotAccount`, a bot's `BotLogin` and `BotUserId`, with its ID-based noreply address in `noreplyEmail`. `GitHubApp.botAccount()` returns the App's bot account, read from `GET /users/<slug>[bot]` once per App slug; the bot's user ID differs from the App ID.
  
  `CheckoutRequest` requires `commitAuthor`. The local, SSH, and exe.dev executors set it as `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL` in the parent's and children's environment, which git prefers to `user.name` and `user.email` in any config. The values aren't secret, so remote workers export them in the command line and the machine's sshd needs no `AcceptEnv` change.
  
  The scheduler reads the bot account for each attempt and sets both `commitAuthor` and, on local and SSH workers, `botLogin` from it. If the account can't be read, the attempt fails before preparation: with an infrastructure failure, which is retried, or without a retry if GitHub refused, for example because the App has no installation.
- Updated dependencies [1f7b315]
- Updated dependencies [8ea9f5b]
- Updated dependencies [d819599]
- Updated dependencies [b3e696a]
- Updated dependencies [4942c44]
- Updated dependencies [80f2eb6]
- Updated dependencies [3d54b01]
- Updated dependencies [9be864d]
- Updated dependencies [b2df567]
- Updated dependencies [9c7ea97]
- Updated dependencies [6388474]
- Updated dependencies [fdbad56]
- Updated dependencies [fdbad56]
- Updated dependencies [2183c07]
- Updated dependencies [9782e74]
- Updated dependencies [e5d9dcb]
  - @usine/core@0.5.0

## 0.2.0

### Minor Changes

- 91e2b70: A loop file can set `permissions: read` to give its attempts a GitHub token that can't push (ADR 0011, amendment of 2026-10-19). The default, `write`, keeps the current token, and a `read` token keeps `pull_requests: write` and `issues: write`, so review loops still post.
  
  Adds `LoopPermissions` to `@usine/core/loop`, `LoopFile.permissions` to `@usine/config/loop`, and a permission level to `GitHubApp.workerToken`, `CheckoutRequest`, `CredentialProvider.issue`, and the engine's run records; a migration adds `permissions` to `usine_trigger_events`, with `write` for existing events. An exe.dev worker refuses `read` attempts with a `credentials` `WorkerCapabilityError`, a `read` checkout gets a pre-push hook that explains the refusal, and a failed `read` attempt is removed without salvage.
- 562ba5f: Adds `mergeable` and `mergeStateStatus` to the pull request payload for `pr` triggers and prompts, and the board marks conflicting pull requests. Each poll refreshes known open pull requests, so base changes and late mergeability results update the board and trigger loops.
- cef956c: Adds `GitHubItemHistory.appChanges(repository, item, since)` to `@usine/github/item-history`, which returns the App's label changes, comments, and reviews on an item as `LabelAdded`, `LabelRemoved`, `Commented`, and `Reviewed`; `Installation` adds `appSlug`. `Operator.githubChanges(runId)` returns each attempt's changes as `RunGitHubChangesView` at `GET /api/runs/:runId/github-changes`, which returns 404 `GitHubItemNotFoundError` for an item that GitHub no longer has.
  
  The run page shows each label change, comment, and review that an agent made on the item where it happened.

### Patch Changes

- ca2e7a5: `GitHubApp` errors include GitHub's reason, and `isRefusal` tells a definite refusal from an unsent request, server error, or rate limit.
- 291d428: Adds `GitHubPolling.missingIssues(repository, numbers)`: the issue numbers GitHub no longer has, 50 per GraphQL request.
- 564449d: An open pull request or failing item that GitHub no longer has no longer stops its repository's poll. The poll logs a warning, drops the item from the cursor, and revokes its unstarted runs; `GitHubPolling.snapshot` fails with `GitHubItemNotFoundError`, exported from `@usine/github/polling`, when the item is missing or GraphQL reports `NOT_FOUND`.
- 5870baf: Rewrites error messages, API errors, CLI output, and web UI text in the Google developer documentation style. Messages name the problem and the fix, use lowercase common nouns, and quote names from configuration, such as `worker "eu-one"`. The startup line in setup mode is now `usine is running in setup mode at …`.
- d933ab6: Each package writes its `tsc -b` build info under `dist/`, so removing `dist` also removes the incremental state. The build info isn't published.
- Updated dependencies [0fc7e8f]
- Updated dependencies [3ed742f]
- Updated dependencies [0275eff]
- Updated dependencies [af28e0e]
- Updated dependencies [759db71]
- Updated dependencies [31137ed]
- Updated dependencies [af28e0e]
- Updated dependencies [66f6b0b]
- Updated dependencies [a55d12d]
- Updated dependencies [b49ed35]
- Updated dependencies [91e2b70]
- Updated dependencies [990612d]
- Updated dependencies [8e2da2d]
- Updated dependencies [01306e6]
- Updated dependencies [5870baf]
- Updated dependencies [99164fa]
- Updated dependencies [b601259]
- Updated dependencies [2729e91]
- Updated dependencies [42720dd]
- Updated dependencies [c604a43]
- Updated dependencies [42780b5]
- Updated dependencies [e5d9483]
- Updated dependencies [cba7d35]
- Updated dependencies [36788c2]
- Updated dependencies [6764fa7]
- Updated dependencies [466e711]
- Updated dependencies [7b157ff]
- Updated dependencies [7882203]
- Updated dependencies [d933ab6]
- Updated dependencies [a3a230c]
  - @usine/core@0.4.0

## 0.1.2

### Patch Changes

- Updated dependencies [5828a95]
- Updated dependencies [8b9d544]
  - @usine/core@0.3.0

## 0.1.1

### Patch Changes

- b9e38a7: Moves expression schemas, environment descriptors, and typed errors from `/model` to `@usine/expression/expression-engine`; update your imports. GitHub contracts are reorganized without changing public entry points.
- 354e598: Creates declared GitHub labels before polling and warns when board lanes or loop triggers use undeclared labels. Label names allow at most 50 characters and no surrounding whitespace.
- 7cf4887: Board moves refresh from GitHub and evaluate their loops at once instead of at the next poll, and moved cards stay in their destination through stale refreshes.
- 4c97cae: Accepts installation tokens when GitHub's clock is slightly ahead, without extending the local lease past one hour.
- Updated dependencies [3f80f88]
- Updated dependencies [162b323]
- Updated dependencies [a36f46e]
- Updated dependencies [333eacd]
- Updated dependencies [bd45cf4]
- Updated dependencies [e7adbd8]
- Updated dependencies [57a374f]
  - @usine/core@0.2.0

## 0.1.0

### Minor Changes

- 16e7212: Adds per-repository board lane maps, item and label projections from polling, live run data on board cards, quarantined item diagnostics, and lane label moves through the operator API.
- 57d383b: Adds GitHub App authentication, installation discovery, per-project installation coverage, local credential loading (mode 0600), and single-repository worker tokens.
- 1a9669d: Polls GitHub with conditional REST requests, stores trigger cursors in the run database, and turns matching loop state into durable events.

### Patch Changes

- Updated dependencies [da13037]
- Updated dependencies [16e7212]
- Updated dependencies [a8d8df4]
- Updated dependencies [27004c2]
- Updated dependencies [57d383b]
- Updated dependencies [fb24c80]
- Updated dependencies [ae86c6c]
- Updated dependencies [6e61cbf]
- Updated dependencies [1a9669d]
- Updated dependencies [bc17c21]
- Updated dependencies [3041f9d]
  - @usine/core@0.1.0

## 0.0.1

### Patch Changes

- 781b664: First publish of the nine usine blocks. `@usine/core` contains the event, run, step, and attempt domain model, the run state machine, and the attempt failure kinds.

# @usine/plugin-github

The `github` plugin of [usine](https://github.com/basaltbytes/usine). It declares the `github.issue` and `github.pr` streams and reads them by polling the registered repositories and, with a GitHub App, from the App's webhook deliveries. The usine server ships it and loads it through its plugin registry, like any other plugin.

0.x APIs change without notice. The package depends on `@usine/plugin`, `@usine/core` and `@usine/github`, and on no other `@usine` package. It lists the `github` host service in `uses` and reaches GitHub only through `PluginGitHub` from `@usine/github/plugin`, which sends requests as the instance's GitHub identity for the registered repositories; the plugin holds no credential. Supply the peer dependency `effect` at the pinned version.

## Exports

| Export                        | What it is                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| default, `gitHubPlugin`       | The `github` plugin: its manifest and its layer                                                      |
| `issueStream`, `pullRequestStream`, `githubStreams` | The streams' descriptors, with their CEL environments (`issueEnvironment`, `pullRequestEnvironment`) |
| `gitHubSourceStreams`         | The names of the streams that the source serves                                                      |
| `GitHubSettings`              | The plugin's settings: `poll_interval`, in seconds, and `webhooks`, `off`, `deliveries` or `endpoint` |
| `checkGitHubSettings`         | The settings check                                                                                   |
| `gitHubApproval`, `gitHubCurrent`, `gitHubDelivered` | The source's `approval`, `current` and `delivered` handlers                                |
| `/polling`                    | `PollingTriggers`, the poll cycle and its hints                                                      |
| `/polling/cycle`              | A poll cycle's outcome: `PollCycle`, `PollFailure`, `LabelFinding`                                   |
| `/polling/deliveries`         | `WebhookDeliveries`, the reading of the App's delivery summaries                                     |
| `/observation`                | `gitHubObservation`, the observation of a fetched issue or pull request                             |
| `/failures`                   | `pollCycleReports`, the failure reports of a poll cycle                                              |

## Polling

Each cycle reads the source's subscriptions, creates the labels that the instance declares in each registered repository, reads the changed issues and pull requests, and hands each to the core's intake. Every registered repository is read, whether or not a loop subscribes to it, so the Board shows its items. A repository's cursor is kept in `PluginCursors` under `poll:<repository>`; it is read again from scratch when a loop starts watching the repository or its trigger changes. The cycle waits for `PluginGitHub.awaitBackoff`, the instance's one GitHub backoff, before each cycle and hint.

## Webhooks

With `webhooks: deliveries`, the source reads the App's delivery summaries through `PluginGitHub.app.deliveries` and re-reads each repository they name. With `webhooks: endpoint`, the server verifies each delivery with the `webhook_secret` secret and hands it to the `delivered` handler. Until #1639 maps plugin secrets, the server reads that secret from `USINE_GITHUB_WEBHOOK_SECRET` and sets the App's webhook URL itself when the endpoint starts, because only the server knows whether the secret is set. A personal identity has no App: the settings check returns the problem `github.webhooks_need_app` at `webhooks.mode` for any mode other than `off`.

## Failures

The source replaces its failures after each cycle, through `PluginFailures`:

| Code                       | When                                                                          |
| -------------------------- | ----------------------------------------------------------------------------- |
| `github.poll_failed`       | A repository's poll failed three cycles in a row, or an item couldn't be read |
| `github.label_not_created` | GitHub refused to create a declared label, keyed `label:<repository>:<label>` |

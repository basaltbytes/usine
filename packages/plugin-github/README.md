# @usine/plugin-github

An issue that a Sentry triage run opens reaches `github.issue` through the usual repository poll. The triage agent can apply the label that an existing loop selects. The issue task links back to the originating run.

The `github.labels` effect accepts `add`, `remove`, and an optional `target`. Binding resolves the item or waited pull request to a repository and item number. An empty change makes no request. The handler reverses changes by exchanging the two lists.

The `github` plugin of [usine](https://github.com/basaltbytes/usine). It declares the `github.issue` and `github.pr` streams and reads them by polling the registered repositories and, with a GitHub App, from the App's webhook deliveries. The usine server ships it and loads it through its plugin registry, like any other plugin.

0.x APIs change without notice. The package depends on `@usine/plugin`, `@usine/core` and `@usine/github`, and on no other `@usine` package. It lists the `github` host service in `uses` and reaches GitHub only through `PluginGitHub` from `@usine/github/plugin`, which sends requests as the instance's GitHub identity for the registered repositories; the plugin holds no credential. Supply the peer dependency `effect` at the pinned version.

## Item identity and retention

The source uses `@usine/github/item` to key issues and pull requests by canonical repository name and number. It orders observations by number. An open item has no settlement time. For other items the source uses the first available value of `mergedAt`, `closedAt`, and `updatedAt`.

## Exports

| Export                        | What it is                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| default, `gitHubPlugin`       | The `github` plugin: its manifest and its layer                                                      |
| `issueStream`, `pullRequestStream`, `githubStreams` | The streams' descriptors, with their CEL environments (`issueEnvironment`, `pullRequestEnvironment`) |
| `gitHubSourceStreams`         | The names of the streams that the source serves                                                      |
| `GitHubSettings`, `GitHubWebhooks` | The plugin's settings, under `plugins.github`: `poll_interval`, in seconds, and `webhooks`, `off`, `deliveries` or `endpoint` |
| `checkGitHubSettings`         | The settings check                                                                                   |
| `gitHubApproval`, `gitHubCurrent`, `gitHubDelivered` | The source's `approval`, `current` and `delivered` handlers                                |
| `/polling`                    | `PollingTriggers`, the poll cycle and its hints                                                      |
| `/polling/cycle`              | A poll cycle's outcome: `PollCycle`, `PollFailure`, `LabelFinding`                                   |
| `/polling/deliveries`         | `WebhookDeliveries`, the reading of the App's delivery summaries                                     |
| `/observation`                | `gitHubObservation`, the observation of a fetched issue or pull request                             |
| `/failures`                   | `pollCycleReports`, the failure reports of a poll cycle                                              |

## Settings

The plugin's settings and secret are in its entry under `plugins.github` in `usine.yaml`. The server ships the plugin, so the entry has no `package`, and the plugin runs with its defaults without an entry.

| Key                      | Default | What it is                                                                                    |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------- |
| `poll_interval`          | `60`    | Seconds between poll cycle starts                                                             |
| `webhooks.mode`          | `off`   | Where webhook hints come from: `off`, `deliveries` or `endpoint`                              |
| `webhooks.public_url`    | none    | With `endpoint`, the URL that GitHub delivers to, ending in `/webhooks/github`                |
| `secrets.webhook_secret` | none    | The environment variable that holds the App's webhook secret, which verifies each delivery    |

The core's CI reconcile has its own interval, `settings.ci_poll_interval`.

## Polling

Each cycle reads the source's subscriptions, creates the labels that the instance declares in each registered repository, reads the changed issues and pull requests, and hands each to the core's intake. Every registered repository is read, whether or not a loop subscribes to it, so the Board shows its items. A repository's cursor is kept in `PluginCursors` under `poll:<repository>`; it is read again from scratch when a loop starts watching the repository or its trigger changes. The cycle waits for `PluginGitHub.awaitBackoff`, the instance's one GitHub backoff, before each cycle and hint.

On the first poll after startup and the first poll at least 10 minutes after each successful check, the source checks the issues that the board still shows as open. If GitHub reports a closed issue or a newer update time, the source fetches the full snapshot and evaluates its loops. It marks deleted and transferred issues as gone.

The check only covers issues the board shows as open. It cannot recover a missed reopen of a settled issue or a missed pull request change, such as a close without a merge.

## Webhooks

With `webhooks: deliveries`, the source reads the App's delivery summaries through `PluginGitHub.app.deliveries` and re-reads each repository they name. With `webhooks: endpoint`, the server verifies each delivery to `POST /webhooks/github` with the `webhook_secret` secret, read from the variable that `plugins.github.secrets.webhook_secret` names, and hands it to the `delivered` handler. In the other modes, the source has no `delivered` handler and the server answers 404. `WebhookEndpoint` sets the App's webhook URL to `public_url` through `PluginGitHub.app.configureWebhook` when the plugin's layer is built, at startup and after a change of its settings or secrets, and logs a warning when it can't. It reports `github.webhook_silent` with the plugin's next poll cycle once ten minutes pass without a verified delivery since the layer was built, until one arrives. A personal identity has no App: the settings check returns the problem `github.webhooks_need_app` at `webhooks.mode` for any mode other than `off`, which refuses a save at `plugins.github.webhooks.mode`, whichever of the plugin's entry and `github.identity` the save changes.

## Failures

The source replaces its failures after each cycle, through `PluginFailures`:

| Code                       | When                                                                          |
| -------------------------- | ----------------------------------------------------------------------------- |
| `github.poll_failed`       | A repository's poll failed three cycles in a row, or an item couldn't be read |
| `github.label_not_created` | GitHub refused to create a declared label, keyed `label:<repository>:<label>` |
| `github.webhook_silent`    | With `endpoint`, no verified delivery in the ten minutes since the layer was built, keyed `webhook:silent` |

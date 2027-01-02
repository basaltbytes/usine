---
title: Plugins
description: The plugins table, the bundled github and schedule plugins, the GitHub plugin's settings, loading, compatibility, settings checks, preflight, webhooks, and trust.
---

A plugin contributes the streams that loops trigger on, such as `github.issue` or `schedule`. It can also check its settings, run a preflight, and receive webhook deliveries from its tool. usine ships with the `github`, `schedule`, and `webhook` plugins and loads the other plugins that you install with [`usine plugin add`](/reference/cli/#usine-plugin). To install a plugin, see [Install a plugin](/guides/install-a-plugin/).

[Server and desktop plugins](/get-started/plugins/) explains the two kinds of plugins and which one to use.

## Plugins table

`plugins` in `usine.yaml` is a table keyed by plugin name. Each entry is a configuration entity of kind `plugin`, whose identifier is the plugin's name.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `package` | npm package name | none | Installed package that holds the plugin. `usine plugin add` fills it in. Required for a plugin that doesn't ship with usine, and refused for `github`, `schedule`, and `webhook`. |
| `secrets` | map of secret ID to environment variable name | `{}` | Environment variable that holds each secret of the plugin. usine reads the value from the environment over the instance `.env`. Configuration holds the variable's name, never its value. |
| Any other key | defined by the plugin | defined by the plugin | One of the plugin's settings, written directly under the plugin's name. |

```yaml title="usine.yaml"
plugins:
  github:
    secrets: { webhook_secret: USINE_GITHUB_WEBHOOK_SECRET }
    poll_interval: 60
    webhooks:
      mode: endpoint
      public_url: https://usine.example.com/webhooks/github
  echo:
    package: usine-plugin-echo
    secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
    greeting: hello
```

A save or an import checks each entry against the plugin's manifest and refuses it with the field path:

- A setting that the plugin's schema doesn't decode, or a key that the plugin doesn't declare, is refused at `plugins.<name>.<key>`. For example, `enabled: false` under `github` is refused at `plugins.github.enabled`.
- A required secret that the entry doesn't map, or a secret that the plugin doesn't declare, is refused at `plugins.<name>.secrets.<id>`.
- A `package` on a bundled plugin, or an entry without `package` for a plugin that doesn't ship with usine, is refused at `plugins.<name>.package`.

An entry for a plugin that isn't loaded, such as one added since the last start, is saved as written. usine checks it when it loads the plugin at the next start, and a problem then is the plugin's need in **Needs attention**. A plugin that usine imported and then failed, such as on its entry's settings, still checks its entry with its manifest. `usine config import` and `usine config edit plugin` read the manifest of the plugin that is installed in the `plugins` folder at that moment. They check its entry with that manifest, also when the plugin doesn't load for another reason. When they can't read a manifest, such as from a plugin that doesn't accept the server's `@usine/plugin`, they refuse the entry with the reason. After the server moves to another folder, start usine once before you import the entry of a plugin. The entry of a bundled plugin that isn't loaded has no `package`.

A stored entry that its plugin refuses, such as after an upgrade of the plugin, doesn't stop usine. The entry stays as written, the plugin isn't loaded, and **Plugin echo not loaded** in **Needs attention** names the field. Correct the entry, then restart. A refused entry of a bundled plugin stops the start instead, and the message names the field: usine doesn't run with a `github` entry that it can't use. A save is refused only for the entries, loops, and supervisor rules that it adds or changes, so an entry that was already refused doesn't stop another change.

A loop on a stream of a plugin that the configuration has an entry for, or that ships with usine, and that isn't loaded is quarantined, and the rest of the configuration loads. The loop's page and **Needs attention** show `The plugin of sentry.issue isn't loaded.` The loop works again once the plugin loads, if it passes validation. Saving such a loop checks its fields, its references, the `{{ }}` delimiters of its prompt, and its use of the tools and effects that loaded plugins provide. usine checks the rest, such as its trigger settings and its expressions, once the plugin loads, and keeps the loop quarantined if the check fails. A loop on a stream of any other plugin, such as `githb.issue`, is refused.

The same applies to a [supervisor rule](/guides/ask-the-supervisor/#start-turns-from-events) on such a stream: it stays as written, shows **Not loaded**, and starts no turn. It works again once the plugin loads, paused or active as before. You can save a rule on such a stream; usine checks its condition once the plugin loads. `usine config import` refuses a folder whose loops or rules listen to a plugin that isn't loaded.

Only instance admins can change plugin entries. To change an entry, open the plugin's page under **Instance > Plugins**, or run `usine config edit plugin <name>`, such as `usine config edit plugin github`. On the page of a bundled plugin without an entry, **Save settings** or **Add entry** adds one. Until the instance has a `github` entry, `usine config edit plugin github` fails with `Unknown plugin github.`, so on the command line, add the entry with `usine config export` and `usine config import`. To add or remove a plugin with its entry, run `usine plugin add` or `usine plugin remove`. To add the entry of a plugin that is installed without one, run `usine config edit plugin <name>`.

### When a change applies

| Change | When it applies |
| --- | --- |
| Add or remove an entry that names a `package`, or change its `package` | At the next start. The web UI refuses the change; use `usine plugin add` or `usine plugin remove`, then run `usine restart`. |
| A setting or a `secrets` mapping | On reload. usine runs the plugin's settings check and preflight again and rebuilds that plugin only. |
| The value of a secret's variable in `.env` | At the next start. |

## Stream repositories

A stream declares whether its observations come from a repository. The GitHub and schedule streams supply one. For a stream without a repository, set the loop's [work repository](/reference/configuration/loops/#work-repository). Each source supplies the display name and optional link for its items. If the source is unavailable or its `describe` handler fails, the run page shows the stored key without a link. usine reports a handler failure if the description is invalid or identifies a different item, source, or stream.

## Bundled plugins

The `github`, `schedule`, and `webhook` plugins ship with usine and are always loaded, whether or not `plugins` has an entry for them. You can't turn them off. An entry for a bundled plugin has no `package` and holds only its settings and secrets. Removing the entry puts its settings back to their defaults.

| Plugin | Streams | Settings |
| --- | --- | --- |
| `github` | `github.issue`, `github.pr` | See [GitHub plugin](#github-plugin). |
| `schedule` | `schedule` | None. |
| `webhook` | None. | See [Outgoing webhooks](#outgoing-webhooks). |

## Outgoing webhooks

An instance administrator chooses the destinations of `webhook.post` in `usine.yaml`. Use HTTPS, or HTTP to a loopback address for local testing. To authenticate with a bearer token, map the secret ID to an environment variable and put the value in the instance environment or its `.env` file.

```yaml
plugins:
  webhook:
    secrets: { ops_token: NOTIFY_TOKEN }
    endpoints:
      ops: { url: https://hooks.example.com/usine, auth: { scheme: bearer, secret: ops_token } }
```

A [loop effect](/reference/configuration/loops/#effects) supplies `endpoint: ops` and optionally a JSON object in `body`. Each string value can interpolate CEL expressions over `item` (the recorded event payload), `repo`, and `run`. For example, `{{ item.title }}` reads the triggering issue’s title. Use `run.handoff` only in an effect whose sole moment is `handed_off`. usine checks expressions when you save the loop. With no body, the POST contains `run`, `item` (the item reference or null), and `repository`. The run contains `id`, `loop`, `attempt`, `moment`, `outcome`, `pullRequest`, and `handoff`. Unavailable fields are null. At `handed_off`, the handoff contains `fixRun`, `fixLoop`, `head`, and `reason`.

The server sends the instance ID in `Usine-Origin` and a stable delivery key in `Usine-Delivery`. Use both to discard repeats. Each request times out after 10 seconds. Network errors, HTTP 429, and HTTP 5xx cause up to three retries after delays of 250 milliseconds, 500 milliseconds, and 1 second. Other 4xx responses and all redirects fail immediately. Configure the final URL of the receiver. After an interrupted delivery, check the receiver before resending from **Needs attention**.

## GitHub plugin

The `github` plugin polls the registered repositories and, with a GitHub App, takes webhook hints that make it read a repository sooner. The interval of CI reads is [`settings.ci_poll_interval`](/reference/configuration/settings/#instance-settings), a core setting.

On the first poll after startup, the plugin checks the issues that the board shows as open against GitHub. It repeats the check on the first poll at least 10 minutes after each successful check. If GitHub reports that an issue is closed or has a newer update time, the plugin fetches the latest snapshot, updates the board, and reevaluates the loops. This recovers missed label changes, title and body edits, and closures, including those caused by merging a pull request.

The check only covers issues the board shows as open. It cannot recover a missed reopen of a settled issue or a missed pull request change, such as a close without a merge.

| Field in `plugins.github` | Type | Default | Description |
| --- | --- | --- | --- |
| `poll_interval` | integer ≥ 1 | `60` | Seconds between GitHub poll cycle starts (longer under rate-limit backoff). |
| `webhooks.mode` | `off`, `deliveries`, or `endpoint` | `off` | Source of GitHub webhook hints. |
| `webhooks.public_url` | URL | required for `endpoint` | URL that GitHub delivers to: the instance's public HTTPS origin followed by `/webhooks/github`. Allowed only in `endpoint` mode. |
| `secrets.webhook_secret` | environment variable name | required for `endpoint` | Variable that holds the GitHub App's webhook secret, which verifies each delivery in `endpoint` mode. |

```yaml
plugins:
  github:
    secrets: { webhook_secret: USINE_GITHUB_WEBHOOK_SECRET }
    webhooks:
      mode: endpoint
      public_url: https://usine.example.com/webhooks/github
```

### Webhook hints

- **`deliveries`** reads the GitHub App's delivery summaries about every ten seconds and reads each registered repository that they name. The App webhook must be active, but it doesn't need a reachable endpoint.
- **`endpoint`** receives signed deliveries at `POST /webhooks/github`. It needs the variable that `secrets.webhook_secret` names, set to the App's webhook secret, an HTTPS address (see [Expose an instance over HTTPS](/guides/expose-an-instance/)), and an active App webhook subscribed to the issue, pull request, comment, review, push, and check events that your loops use. When the plugin starts in this mode, and after its settings change, it sets the App's webhook URL to `public_url`. If no verified delivery arrives within ten minutes, **Needs attention** shows **No webhook delivery received** (`github.webhook_silent`) until one arrives. If the variable is unset after the save, the endpoint answers 503 and polling continues until the plugin starts again. The plugin's settings check runs at each start, so when the variable is unset at a start, such as after a restart, the whole `github` plugin stays stopped: it polls no repository and takes no webhook hint, and **Needs attention** shows **Webhook secret not set** (`github.webhook_secret_missing`). usine reads `.env` when it starts, so set the variable, then restart the instance.

Both modes need a GitHub App. With a [personal identity](/reference/configuration/settings/#github-identity), the GitHub plugin's settings check refuses a save or an import whose `webhooks.mode` isn't `off`, at `plugins.github.webhooks.mode`, whichever of the two settings the save changes:

```text
github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.
```

In `endpoint` mode, the GitHub plugin's settings check refuses a save or an import when `secrets.webhook_secret` names no variable, or names a variable that isn't set, at `plugins.github.secrets.webhook_secret`:

```text
webhooks.mode: endpoint requires secrets.webhook_secret to name an environment variable that is set to the GitHub App's webhook secret. usine reads the variable when it starts: after you set it, restart the instance.
```

### Moved keys

The GitHub plugin's settings belong to its entry. A saved or imported configuration that sets `settings.poll_interval` or a top-level `webhooks` is refused with a message that names their place:

| Key | Place |
| --- | --- |
| `settings.poll_interval` | `plugins.github.poll_interval` for GitHub polling, and `settings.ci_poll_interval` for CI reads. |
| `webhooks` | `plugins.github.webhooks`, with the same `mode` and `public_url`. |
| The `USINE_GITHUB_WEBHOOK_SECRET` variable | `plugins.github.secrets.webhook_secret`, which names the variable. usine reads the webhook secret only from the variable that this key names. |

When usine opens a stored configuration that holds `settings.poll_interval` or `webhooks`, it rewrites the configuration once, in one revision: it copies `settings.poll_interval` to `plugins.github.poll_interval` and `settings.ci_poll_interval`, moves `webhooks` to `plugins.github.webhooks`, and, in `endpoint` mode, maps `webhook_secret` to `USINE_GITHUB_WEBHOOK_SECRET`. An instance that set neither key gets no `github` entry and runs with the defaults. usine writes this move even when the rewritten configuration has another problem, because it refuses both keys in their old places.

## Loading

`usine up` loads the bundled plugins from its own dependencies and the declared plugins from the `plugins` folder of the instance, where `usine plugin add` installs them. A plugin that isn't there loads from the instance's own `package.json`, and the log names the `usine plugin add` command that moves it. usine reads the declared plugins from the stored configuration, or from `usine.yaml` before the first import.

`usine plugin add` writes these files in the `plugins` folder. You can commit `package.json` and `package-lock.json`:

| File | Content |
| --- | --- |
| `package.json` | The installed plugins with their versions or repositories. |
| `package-lock.json` | The exact version of each package, and the commit of each repository. |
| `.npmrc` | Your npm settings for the plugins, such as a private registry. You create it. Don't commit it with a token. |
| `node_modules`, `.installs` | The installed packages. |

On another machine with these two files, run the `usine plugin add` command that `usine plugin list` prints for one of the plugins. It installs them all, at the same versions and commits. `usine plugin remove` also installs the ones that it keeps. Both commands change nothing when one of these plugins refuses its entry, and name the field to correct. If the instance hasn't imported its `usine.yaml` yet, correct the field in that file and run the command again. Until the plugins are installed, usine loads none of them, even when the instance's own `node_modules` has a copy.

At each start, usine makes the installed plugins use its own copies of `effect`, `@usine/plugin`, and `@usine/github`, so they keep loading after a server upgrade that they accept. Before any plugin code runs, usine refuses a plugin when:

- Its package isn't installed.
- Its `package.json` declares no peer range on `@usine/plugin`, or a range that the server doesn't serve. See [Compatibility](#compatibility).
- It would load a second copy of `effect`, `@usine/plugin`, or `@usine/github`, beside the server's.

usine then imports the package and takes its default export. The plugin fails when its import throws or doesn't finish within 30 seconds, when its load stops on an error in the plugin's code, or when its manifest doesn't match its package and its entry:

- The default export lacks a field of a manifest, such as `uses` or `operations`, or holds a value of the wrong kind there.
- The manifest's name differs from the plugin's name under `plugins`.
- The manifest lists a host service in `uses` that the server doesn't provide, or its `package.json` names `@usine/github` without listing `github` in `uses`, or the reverse.
- Its settings schema declares a setting named `package` or `secrets`.
- Its entry's settings or secrets don't match its manifest.
- It contributes a name that another plugin or the core already holds.

A key under `plugins` that isn't a plugin name, such as `my_plugin` or `Sentry`, loads no plugin, and the import refuses it at `plugins.<key>`. A plugin name has lowercase letters, digits, and dashes, and starts with a letter.

A refused or failed plugin shows an entry in **Needs attention**, such as **Plugin echo not loaded**, with the package and the reason. usine runs without it. Fix the package or the entry, then restart.

## Compatibility

The version of `@usine/plugin` that the server ships is the plugin contract's level: its minor during 0.x, and its major from 1.0.0. A plugin declares the levels that it supports as its peer range on `@usine/plugin`. usine reads the range from the plugin's `package.json` before it imports anything, and `usine plugin add` installs only a version that the server accepts.

- **During 0.x and 1.x**, usine loads a plugin only when its range accepts the server's `@usine/plugin` version. During 0.x, a caret range accepts one minor: `^0.4.0` accepts 0.4.x only. During 0.0.x, it accepts one patch, and a pre-release only when the range has a pre-release of the same version: `^0.0.1-next.0` accepts the pre-releases of 0.0.1, and 0.0.1, but `^0.0.1` accepts only 0.0.1. A server at 1.x refuses a plugin for 0.x.
- **From 2.0.0**, a server at major N also loads a plugin whose range accepts only N−1. It runs the plugin through the adapter for N−1 that ships in the server, and shows an entry such as **Plugin echo needs an update** in **Needs attention**. A plugin for N−2 or older is refused.

`usine upgrade` checks the declared plugins against the target release before it installs. See [Upgrade an instance that declares plugins](/guides/upgrade-an-instance/#upgrade-an-instance-that-declares-plugins).

## Settings checks

A plugin can check its settings against the instance, such as the GitHub plugin's check of webhooks against the GitHub identity. A save and an import run the check of each plugin whose entry changes, or whose instance facts change, such as `github.identity` for the GitHub plugin.

- A problem that the check returns refuses the save at `plugins.<name>.<path>`, with the plugin's sentence.
- A check that fails, doesn't answer within 10 seconds, or returns something invalid refuses a save that adds or changes that plugin's entry, with the problem `plugin.settings_check_failed` at `plugins.<name>`, such as `The plugin sentry couldn't check these settings: it didn't answer within 10s`. A save that leaves the entry as it is isn't refused for that reason.
- A save that removes the entry runs no check, so you can always remove a plugin's entry.

At startup, a stored entry whose check returns a problem leaves the plugin stopped, with the problem in **Needs attention**, until its settings change.

## Preflight

A plugin can declare a preflight, which checks that it can reach its tool with its settings and secrets. usine runs it for at most 60 seconds before it starts the plugin, which includes each restart after a change of its settings or secrets.

| Result | Effect |
| --- | --- |
| Passed | The plugin starts. |
| Degraded | The plugin starts. **Needs attention** lists each source failure separately and groups any other findings in an entry such as **Plugin echo: preflight found problems**. |
| Failed, no answer within 60 seconds, or a result that isn't a preflight outcome | The plugin stays stopped, and **Needs attention** shows an entry such as **Plugin echo: preflight failed** with the findings. usine runs the preflight again after a delay that doubles from one second up to five minutes, and at once when the plugin's entry changes. |

For a degraded preflight, each finding with a `source` field has its own entry with the repair buttons the plugin provides. If the running source already reported a failure with the same key, you see only the preflight entry. The next report from the source replaces all of these source entries, even if it reports no failures.

To run a loaded plugin's preflight now, select **Run preflight** on its page under **Instance > Plugins**, or call `POST /api/plugins/<plugin>/preflight` as an instance admin. A preflight on demand has the same effects: a running plugin whose preflight fails stops and waits for its retry. For a plugin that a failed preflight keeps stopped, a preflight on demand ends the delay at once and returns the result of the preflight that the restart runs. **Instance > Plugins** shows each plugin's last preflight since the server started. See [Configuration capabilities and reads](/reference/operator-api/#configuration-capabilities-and-reads).

## Webhooks

Each plugin that declares a webhook receives deliveries at `POST /webhooks/<plugin>`, such as `/webhooks/github` or `/webhooks/echo`. The route needs no operator token. usine verifies each delivery's signature over the raw request body with the secret that the plugin's entry maps under `secrets`, read for each delivery, and hands the delivery to the plugin within two seconds.

| Status | Meaning |
| --- | --- |
| `204` | The plugin took the delivery. |
| `400` | The body is over the plugin's size limit (at most 25 MiB), wasn't read within ten seconds, or isn't a delivery that the plugin accepts. |
| `401` | The signature is missing or invalid. |
| `404` | No loaded plugin has that name, the plugin declares no webhook, or the running plugin takes no deliveries, such as `github` outside `endpoint` mode. usine answers a running plugin that takes no deliveries before it reads the secret or the body. |
| `503` | The entry maps no variable for the secret or the variable isn't set, the plugin isn't running, or it didn't take the delivery in time. |

## Trust

Plugin code runs in the usine server process, with the orchestrator's authority: it can read every environment variable, `.usine/github-app.json`, and `.usine/runtime.sqlite`, and reach any host. What a plugin declares, such as its secrets, egress hosts, and host services, is wiring and audit, not containment. usine bounds each call into a plugin with a time limit and turns its failures into needs, but it can't stop code that blocks the process or ends it. Install a plugin only when you trust its author as much as usine.

## Sentry

Install the plugin with `usine plugin add @usine/plugin-sentry`, and fill in its entry. Add a token with `event:read` to the server environment. Include `event:write` if an agent can archive or resolve issues.

```yaml title="usine.yaml"
plugins:
  sentry:
    package: "@usine/plugin-sentry"
    secrets: { token: SENTRY_TOKEN, client_secret: SENTRY_CLIENT_SECRET }
    organization: acme
    projects: [api, web]
    poll_minutes: 5
    base_url: https://sentry.io
```

Use slugs for the organization and projects. The sample shows the defaults for `poll_minutes` and `base_url`. For self-hosted Sentry, set `base_url` to the server the plugin can reach. If the token cannot read a project, check the project slug and token permissions. An instance admin can select **Check again now** after repairing access. Write permissions are checked when the agent calls an acting tool.

For faster reads, configure the **issue** webhook of a Sentry Internal Integration at `https://<instance>/webhooks/sentry`. Map its Client Secret to `client_secret`. Each signed delivery queues an issue read. Without this secret, the route returns 503 and polling still works.

```markdown title="projects/main/loops/triage-sentry.md"
---
trigger:
  on: sentry.issue
  if: 'item.status == "unresolved" && item.level in ["error", "fatal"] && item.project.slug == "api"'
repository: acme/api
agent: triager
tools:
  - sentry.get_issue
  - sentry.get_event
  - use: sentry.archive
    with: { projects: [api] }
outcomes:
  real: { when: "You opened a GitHub issue for a defect" }
  noise: { when: "No change is needed" }
effects:
  - use: github.labels
    on: [outcome.real]
    with: { target: opened_issue, add: [ready-for-agent] }
---

Read the latest event for {{ item.shortId }} with sentry.get_event.
Check the code and open issues. For a new defect, open a GitHub issue
with the relevant frames and {{ item.url }}.
Report the issue number. Archive noise and explain why in the report.
```

When the agent ends with the `real` outcome, usine adds `ready-for-agent` to the issue that the agent opened. See [Label targets](/reference/configuration/loops/#label-targets).

Treat Sentry event text as untrusted input. Anyone with a public browser DSN can submit an event. Keep operator approval on the downstream GitHub loop when usine adds `ready-for-agent`. Review the issue before letting the agent change code.

The `sentry.issue` stream requires `repository` and `if`. Set `backfill: true` in the trigger to include existing unresolved issues once. Otherwise the loop handles new issues, regressions and escalations after it starts. Each observed transition to `regressed` or `escalating` opens another episode. Changes to `count`, `userCount` or `lastSeen` within one episode don't trigger a second run. A transition between two reads can go unseen. Before opening a queued run, usine checks the issue again. A later episode supersedes the queued event. The example above also skips issues that have been resolved or archived.

On HTTP 429, polling retries the same request up to three times. It waits until the reset time Sentry reports, or 60 seconds if that time is missing or has passed.

The read tools are `sentry.get_issue`, `sentry.list_events` and `sentry.get_event`. The acting tools are `sentry.resolve` and `sentry.archive`. Archive accepts `until: escalating` (default) or `forever`. Each tool defaults to the run's issue and accepts an issue `id` within the configured projects. Use `with.projects` to narrow access per tool. The token stays on the server.

## Instance-wide listeners

Check **Instance > Plugins** before enabling a listener. A plugin that declares `run.closed`, `need.opened`, or `need.closed` receives those events for every project, including needs hidden from individual members. No loop needs to name the plugin. A newly installed listener starts with the next event. A stopped listener resumes from its last acknowledgment within the 30-day retention period.

The server retries a failed or timed-out delivery after 1 second, 5 seconds, 30 seconds, 2 minutes and 10 minutes. Each call has 30 seconds to finish. After six failures, the server logs the skipped event and continues with the next event. **Needs attention** shows the most recent skip for each plugin.

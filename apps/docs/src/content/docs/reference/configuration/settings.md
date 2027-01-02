---
title: Settings
description: Instance settings, supervisor configuration, web pages, GitHub identity, browser origins, trusted proxies, and tracing.
---

Edit stored instance settings in **Instance > Settings** or with `usine config edit settings instance`. The settings document contains `version`, `settings`, `operator`, `github`, `auth`, and `tracing`. Secrets come from `.env` and stay outside configuration revisions. Plugin settings, such as the GitHub poll interval and webhook hints, are in each plugin's entry under `plugins`; see [Plugins](/reference/configuration/plugins/).

## Instance settings

Fields in this table belong to `settings`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `ci_poll_interval` | integer ≥ 1 | `60` | Seconds between the reads of CI for the pull requests that wait for it (subject to rate-limit backoff). The GitHub poll interval is [`plugins.github.poll_interval`](/reference/configuration/plugins/#github-plugin). |
| `max_children` | integer ≥ 1 | `4` | Maximum child sessions one attempt can start over its lifetime. |
| `max_factory_depth` | integer ≥ 1 | `5` | Maximum trigger depth on [factory streams](/reference/configuration/loops/#factory-streams). Lowering it quarantines stored loops above the limit. |
| `max_attempt_minutes` | integer ≥ 1 | unlimited | Wall-clock limit per attempt in minutes (excluding pauses, operator holds, and orchestrator downtime). |
| `max_attempt_tokens` | integer ≥ 1 | unlimited | Token limit per attempt across all sessions. |
| `max_background_wait_minutes` | integer ≥ 1 | unlimited | Maximum minutes an answered child waits for background work before returning its last answer, and an idle Claude Code child waits for the turn of an unread message before it fails. See [Background work](#background-work). |
| `max_reattach_minutes` | integer ≥ 1 | unlimited | Maximum minutes usine tries to reattach an attempt after a restart before the attempt fails. See [Reattachment after a restart](#reattachment-after-a-restart). |
| `allow_usage_credits` | boolean | `false` | Whether Claude Code children continue on usage credits after the Claude subscription plan hits its limit. Ignored by other harnesses. See [Usage credits](#usage-credits). |
| `repository_trust` | `members`, `all`, or `none` | `members` | Which checkouts' own configuration agents load: instruction files, skills, hooks, and settings. See [Repository trust](#repository-trust). |
| `supervisor` | object | unset | Brain spec (`harness`, `model`, `options`) for the supervisor. See [Supervisor](#supervisor). |
| `supervisor_event_turns_per_day` | integer ≥ 1 | unlimited | Maximum [event turns](/guides/ask-the-supervisor/#start-turns-from-events) the instance queues per UTC day. Instance Settings shows today’s count. |
| `supervisor_persona` | nonblank string | unset | Markdown instructions for every supervisor turn. See [Standing instructions](#standing-instructions). |
| `supervisor_image_pull_timeout_minutes` | integer ≥ 1 | unlimited | Timeout in minutes for each supervisor sandbox image pull (requires restart). |
| `supervisor_limits` | object | defaults below | Resource limits for supervisor sandbox containers (requires restart). See [Host limits](#host-limits). |
| `output_retention_days` | integer ≥ 1 | keep all | Days after an issue or pull request closes or merges before usine deletes the content of its [step outputs](/reference/configuration/agents/#step-outputs). See [Output retention](#output-retention). |
| `upgrade_channel` | `latest` or `next` | `latest` | npm channel for instance-local `@usine/server` pins and managed global installations. |
| `upgrade_mode` | `off`, `propose`, or `automatic` | `propose` | For managed global installations, disable checks, propose upgrades, or install as soon as a check finds a release. |
| `web_pages` | `all` or `essential` | `all` | Pages shown in the web UI: every page, or essential operational pages only. See [Web pages](#web-pages). |

usine ignores obsolete `coordinator`, `parent_model`, and `parent_effort` keys in imported files and strips them from stored settings; every attempt runs on the event-driven [coordinator](/reference/configuration/agents/#coordinator).

```yaml
version: 2
settings:
  ci_poll_interval: 30
  max_children: 4
  max_attempt_minutes: 120
  max_attempt_tokens: 5000000
```

When a runaway limit is set, usine sends a warning at 80% and fails the attempt with `RunawayFailure` at 100% (no automatic retry). Pauses and operator holds stop the wall-clock counter while tokens still count, and restarts preserve accumulated usage.

### Background work

When a harness that reports background work (such as Claude Code running tests or a CI watch) answers while background tasks are still running, usine keeps the child session open until the tasks finish and any triggered follow-up turn completes (or until five minutes pass after background work ends with no new turn and no operator message). Codex and Pi report no background work and return immediately.

After 15 minutes, **Needs attention** lists each remaining task with its kind and description. Select **Return the answer now** to stop the background work and return the stored answer. This has the same effect as reaching the configured wait limit. If operator input has already requested a new turn, the session refuses to return the previous answer. By default the session can wait indefinitely.

Set `max_background_wait_minutes` to cap that wait. When the limit expires while background work is still running, usine returns the child's last answer, stops the background tasks, logs a warning, and salvages uncommitted work on write-access checkouts. Changes apply to new attempts; operator holds and pauses keep the child open past the limit.

The same limit applies when Claude Code is idle but hasn't read a message that it was sent, for example because the message was lost in a restart. When the limit expires, the child fails with an error that says that no turn started, and usine salvages uncommitted work on write-access checkouts. The time counts from when Claude Code becomes idle, or from the release of a held child. If you send another message meanwhile and Claude Code drops it, or completes it without a turn, the time starts again. The time doesn't run while Claude Code works on another message, and starts again when that message ends without a turn. A Claude Code version that doesn't report when it is idle has no such limit. Without a limit, the child waits until Claude Code reports the message or you send another one.

### Reattachment after a restart

After a restart, usine reattaches each open attempt to its checkout and saved session. While the worker, its provider, or GitHub can't be reached, usine tries again after one second, then after twice the last delay, up to every 30 seconds. The attempt keeps its worker slot, and the run shows the last error. By default usine tries until it succeeds or you cancel the run. A missing checkout or refused access fails the attempt at once.

Set `max_reattach_minutes` to free the slot of a worker that stays offline. When the limit passes, usine stops a try that is still running, the attempt fails, the log names the limit and the last error, and usine salvages uncommitted work if it can reach the checkout. The time counts from each restart. Changes apply to new attempts: an attempt keeps the limit that it started with, and one from before the setting existed has no limit.

### Usage credits

When a Claude subscription hits its usage limit on an account with usage credits enabled, Claude Code bills subsequent requests to credits. By default (`allow_usage_credits: false`), usine closes the child on the first credit-billed report and enters a capacity-group wait until the plan window resets (see [Provider capacity waits](/guides/retry-a-run/#provider-capacity-waits)). Set `allow_usage_credits: true` to let Claude Code attempts continue on usage credits. This setting applies to attempts only, not the supervisor.

### Repository trust

A repository can have its own configuration for a harness, such as `AGENTS.md`, `.claude/skills`, and `.claude/settings.json`. `repository_trust` decides in which checkouts agents load it:

| Value | The agent loads the repository's configuration |
| --- | --- |
| `members` | In every checkout, except for a pull request from a fork |
| `all` | In every checkout, forks included |
| `none` | Never |

The setting applies to agents on Claude Code and Codex. [Repository configuration](/reference/configuration/agents/#repository-configuration) lists what each harness loads.

A pull request counts as a fork's when its head branch is in another repository, also when its author is a member. A run about such a pull request doesn't load the configuration, also when it checks out the default branch. Issues and schedules check out the repository's default branch, so an issue from an outsider doesn't change what the agent loads. Its text still reaches the agent. If usine can't tell where the branch of a pull request is, the agent doesn't load the configuration.

The repository's hooks and MCP servers run on the worker with the agent's credentials, and its settings can change the environment of the harness, such as the address of the model provider. With `all`, this includes pull requests from forks: anyone who can open a pull request can then run code with these credentials, as soon as a loop runs on it.

Change it in **Instance > Settings**. A change applies to new attempts. For each attempt, the server log has the decision, the value of the setting, and the reason.

```yaml
settings:
  repository_trust: none
```

### Output retention

A step output can hold source code: a walkthrough carries the old and new contents of every changed file. Without `output_retention_days`, usine keeps the content of every output. With it, usine deletes, at startup and every hour, the content of each output whose issue or pull request closed or merged more than that many days ago, whatever the outcome of the attempt that stored it. The close time is the time of the merge, or of the close. For a pull request closed without merging, it is the time of the pull request's last change that polling stored, which is the close or later. usine never deletes the content of an output of an open item, of an item that polling never stored, or of a schedule run.

The output's name, type, commit, size, and SHA-256 stay. The task page shows it as removed, with the time it was removed, and `GET /api/runs/:runId/outputs/:name` answers `410`; see [Step outputs](/reference/operator-api/#step-outputs). A change to the setting applies at the next hourly pass. Raising it later doesn't restore deleted content.

```yaml
settings:
  output_retention_days: 30
```

## Supervisor

The supervisor observes and operates the factory for a member and inspects repository source code to answer questions about code and runs. Each turn reopens its saved conversation, exposes read-only operator tools scoped to the posting member, and turns mutating operator calls into permission requests unless covered by a standing grant. See [Ask the supervisor](/guides/ask-the-supervisor/) and [Conversations](/reference/operator-api/#conversations).

| Field in `settings.supervisor` | Type | Default | Description |
| --- | --- | --- | --- |
| `harness` | `antigravity`, `claude`, `codex`, or `pi` | required | Harness that runs supervisor turns. |
| `model` | string | required | Model ID for the selected harness. |
| `options` | map of option ID to text, `true`, or `false` | none | Options for the harness and the model, as in an agent. `options.effort` is the reasoning effort of supervisor turns. Without it, the harness uses its own default. The settings form shows only the effort: change the other options as text, and save before you switch to the form. See [Options](/reference/configuration/agents/#options). |

```yaml
version: 2
settings:
  supervisor:
    harness: claude
    model: claude-sonnet-5-6
    options:
      effort: medium
  supervisor_persona: |-
    Review the oldest pull requests first.
    Ask the owner before merging a release.
```

Configure the supervisor in `/setup` (accessible to instance admins in both `all` and `essential` mode), in **Instance > Settings**, or via `usine config edit settings instance`. Saving rejects harnesses that cannot serve the supervisor role (Antigravity, Claude Code, Codex, and Pi are supported).

### Standing instructions

As an instance admin, enter Markdown in **Instance > Settings > Supervisor persona** or set `settings.supervisor_persona` with `usine config edit settings instance`. Clear the field or omit the key to remove the instructions. Turning off **Run a supervisor** preserves them.

The supervisor receives the same trusted instructions in every project and instance conversation. Changes apply on the next turn, including when a conversation resumes after a permission request. The persona grants no permissions. Keep secrets and project-specific confidential information out of it.

To view or revert a change, open **Instance > Settings > History**. Reverting a settings revision also reverts the other settings changed in that revision.

### Supervisor placement

usine chooses placement automatically at startup based on configured `workers` (reported as `placement` by `GET /api/conversations/status`):

- **Orchestrator host (`host`)**: used whenever any worker has `kind: local`. Turns run directly under the orchestrator's Unix user with the harness's local login and full local tool set, requiring no container runtime or extra sign-in. Repository snapshots (without `.git`) are copied into `.usine/supervisor/host/<sha256>/workspace` per turn and cleaned up afterward. Only instance admins can post messages; readiness runs local harness preflight (cached for five minutes on pass, 30 seconds on failure).
- **Supervisor sandbox (`container`)**: used when no worker is local. Each turn runs inside a disposable, network-isolated container on the orchestrator host with repository snapshots mounted read-only at `<owner>/<repo>`, no instance secrets mounted, an in-memory harness home sized to `conversation_size_mib`, and a model relay over the container exec channel (see [Model route](#model-route)).

A member can also run their own turns on their computer, whatever the placement of the instance. No setting turns this on or off, and it doesn't need `settings.supervisor`: the member chooses the harness, model, and effort for the conversation. Those turns receive the [standing instructions](#standing-instructions) but use neither the provider credentials nor the limits of the instance. See [Run the supervisor on your computer](/guides/run-the-supervisor-on-your-computer/).

### Tools per harness

In the supervisor sandbox (`container` placement), each harness keeps the following native tools (on `host` placement, turns keep the same tools as local attempts):

| Harness | Sandbox tools |
| --- | --- |
| Antigravity | Native workspace tools in planning mode, isolated inside the network-disabled container with read-only source mounts. |
| Claude Code | `Read`, `Grep`, and `Glob` only. |
| Pi | `read` (up to 2 MiB), `grep`, `find`, and `ls` only; runs inside the orchestrator process with file commands executed in the container (4 MiB output cap). |
| Codex | All native tools (including shell and `apply_patch`), isolated inside the network-disabled container with read-only source mounts. |

### Model route

In the supervisor sandbox, model requests route outside the container without placing credentials inside it:

- **With a worker gateway**: requests forward over SSH to the first SSH worker's configured gateway, so the orchestrator host needs no local provider login.
- **Without a gateway**: the orchestrator attaches credentials from the host's managed harness logins (`CLAUDE_CONFIG_DIR`/Claude setup token or API key, or `CODEX_HOME`/ChatGPT OAuth or OpenAI API key configured via **Provider connections** or `usine login`). ChatGPT tokens refresh automatically when expired. Without a gateway, the sandbox does not use standalone `claude auth login` credentials; connect Claude through usine instead. Container-sandbox Antigravity requires a worker gateway holding the `google` slot. Pi uses its own `~/.pi/agent` login on either route.

### Host requirements

Instances with a local worker only need the chosen harness installed and signed in on the orchestrator host.

Instances running the supervisor sandbox require `docker` or `podman` on `PATH` for the orchestrator user (Podman takes precedence if both are installed):

| Host | Requirements |
| --- | --- |
| Linux with Docker | cgroup v2 with CPU, memory, swap, and PID controllers; `usine` user in `docker` group (dedicate the host to usine). |
| Linux with Podman | Same cgroup v2 controllers; rootless Podman cannot run under systemd `NoNewPrivileges=yes` (use Docker with the systemd guide). |
| macOS with Docker Desktop | Docker Desktop running, with the instance folder inside a shared path such as `/Users`. |
| Windows (WSL2) | Docker Engine installed inside Ubuntu WSL2 with cgroup v2 (do not use Docker Desktop's WSL integration; see [Run usine on Windows](/guides/run-usine-on-windows/)). |

usine prepares the sandbox image only when you set `settings.supervisor`, either at startup or while usine is running. It uses the release's cached worker image (`ghcr.io/basaltbytes/usine-worker`) when available. Otherwise, it pulls the image in the background and retries every minute on failure. Set `settings.supervisor_image_pull_timeout_minutes` to limit each pull. Clearing `settings.supervisor` cancels an active pull or check and stops retries.

Each running turn in the sandbox can use up to [`supervisor_limits.memory_mib`](#host-limits) of the host's memory (1 GiB by default), on top of the memory that the orchestrator uses. Turns of different conversations run at the same time without a limit, so size the host for the number of conversations that you expect to run at once.

Before reporting `ready`, usine finds the container runtime, removes the containers that an earlier process left, and verifies container limits, relay connectivity, and home persistence. When one of these steps fails, such as while Docker starts after a reboot, `GET /api/conversations/status` reports the reason, and usine checks again every minute until the check passes. A message or a queued turn that arrives after a failure starts a new check at once and waits up to 30 seconds for it. You don't need to restart usine after you fix the cause. If usine couldn't remove its containers from one runtime and then finds the other, such as Docker after Podman, turns stay refused until the containers on the first runtime are gone.

### Host limits

Sandbox container limits always apply (with defaults below); changes require an orchestrator restart.

| Field in `settings.supervisor_limits` | Default | Description |
| --- | --- | --- |
| `cpus` | `1` | CPU quota in cores (fractional values allowed). |
| `memory_mib` | `1024` | Container memory limit in MiB (minimum `256`; swap disabled). Includes in-memory home and `/tmp`. |
| `pids` | `256` | Maximum processes and threads (minimum `64`). |
| `tmpfs_size_mib` | `64` | `/tmp` size in MiB (minimum `1`; `/dev/shm` is fixed at `16` MiB). |
| `model_request_mib` | `32` | Maximum model request body in MiB (minimum `1`; oversized requests return HTTP 413). |
| `protocol_frame_mib` | `4` | Maximum incoming supervisor Codex protocol frame in MiB (minimum `1`). |
| `conversation_size_mib` | `128` | Maximum in-memory harness home and saved archive size per conversation in MiB (minimum `1`). |

`conversation_size_mib + tmpfs_size_mib` must not exceed half of `memory_mib`.

```yaml
settings:
  supervisor_limits:
    cpus: 1
    memory_mib: 1024
    pids: 256
    tmpfs_size_mib: 64
    conversation_size_mib: 128
```

### Saved conversations

In sandbox mode, each conversation's harness home is saved atomically as `.usine/supervisor/homes/<sha256>.tar` after each turn (up to `conversation_size_mib`; exceeding that limit keeps the prior archive and fails the turn). Pi stores its session files under `.usine/supervisor/conversations/<sha256>/workspace/.usine/pi` subject to the same limit: a message or compaction summary that takes them past it stops the turn, and later turns of the conversation are refused until you raise the limit. Source caches verify fetched Git objects and omit absolute symlinks.

## Web pages

`settings.web_pages` controls which pages the web UI displays (`all` or `essential`). It affects UI presentation only: role bindings and the operator API/MCP endpoints remain unchanged.

```yaml
settings:
  web_pages: essential
```

In **essential mode** (`web_pages: essential`), every member (including instance admins) sees:

- **Overview** (without **Statistics**)
- Each project's **All tasks**, **Board**, and **Loops** (Flow view, list, and loop pages, where maintainers can edit loops and declared labels)
- Task pages, run drawers, and run pages (including actions such as **Approve**, **Retry**, and **Run again**)
- **Conversations** and the header supervisor inbox while `GET /api/conversations/status` reports `ready` (permission requests offer **Allow once** and **Deny** only, because Standing grants is hidden)

The web UI hides **Instance** pages (**Agents**, **Workers**, **Members**, **Settings**), each project's **Settings** (**General**, **Access**, **History**), **Tokens**, **Statistics**, and links pointing to them (such as **Edit agent** or **Open worker**). Visiting a hidden URL displays **Page not shown** with instructions to switch back; visiting `/conversations` while the supervisor is not ready displays **Supervisor not ready** and points admins to `/setup`.

`/sign-in` and `/setup` work in both modes: instance admins can open `/setup` in essential mode to check supervisor status, update the supervisor brain, or manage provider connections.

Essential mode works best when your bootstrap `usine.yaml` registers your repositories and project before startup (see [Run usine locally](/guides/run-usine-locally/)). To switch between `essential` and `all` at any time (with live updates on open browser tabs):

```sh
usine config edit settings instance
```

## Instance metadata

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | integer | required | Configuration format version (`2`). |
| `operator` | GitHub login | omitted | Login used for initial instance enrollment. Ignored with a [personal identity](#github-identity). |

## GitHub identity

`github.identity` selects the GitHub account that usine acts as when it polls, changes labels, and runs attempts.

| Field in `github` | Type | Default | Description |
| --- | --- | --- | --- |
| `identity` | `app` or `personal` | `app` | `app` acts as the instance's GitHub App. `personal` acts as your own GitHub account, with the token of your `gh` login or `USINE_GITHUB_TOKEN` (requires restart). |

```yaml
github:
  identity: personal
```

With `identity: personal`, every worker must have `kind: local`. Saving, importing, or starting a configuration that breaks this rule fails with this message:

- `github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.`

Webhook hints need a GitHub App, so with `identity: personal`, [`plugins.github.webhooks.mode`](/reference/configuration/plugins/#webhook-hints) must be `off`. The GitHub plugin's settings check refuses a save or an import that breaks this rule at `plugins.github.webhooks.mode`, whichever of the two settings the save changes:

- `github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.`

Before the runtime starts, setup saves this field when you choose **Use my GitHub login** or **Create a GitHub App**. A change to `github` applies at the next start, so the web UI rejects it while the runtime runs. Run `usine config edit settings instance`, then `usine restart`. See [Use your GitHub login](/guides/use-your-github-login/) for the token, sign-in, and what attempts can access.

## Browser origins

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `auth.origins` | list of origins | `[]` | Extra exact origins allowed for browser API requests (requires restart). |

```yaml
auth:
  origins: [https://client.example.com]
```

The server origin and `--ui-url` are always allowed. Browser origins require HTTPS except on loopback. For a native client, specify a lowercase app origin such as `myapp://client`. The desktop origin `usine-desktop://app` is always allowed. App origins require Bearer authentication and receive no credentialed CORS header. Wildcards and `null` are rejected. See [Expose an instance over HTTPS](/guides/expose-an-instance/).

## Trusted proxies

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `auth.trusted_proxies` | list of CIDR networks | `[]` | Reverse proxies whose `X-Forwarded-For` header identifies client IP addresses for sign-in rate limiting (requires restart). |

```yaml
auth:
  trusted_proxies: [127.0.0.1/32, ::1/128]
```

Sign-in endpoints enforce 60 requests per minute per client IP and 600 per minute instance-wide. When a connection arrives from a listed CIDR network (no host bits set), usine reads `X-Forwarded-For` from right to left and picks the first untrusted IP address. Only list proxies you control.

## Tracing

Omit `tracing` to disable OpenTelemetry span export. Changes require a restart.

| Field in `tracing` | Type | Default | Description |
| --- | --- | --- | --- |
| `otlp_url` | HTTP or HTTPS URL | required | Exact OTLP/HTTP traces endpoint without credentials or query strings. |
| `service_name` | non-blank string | `usine` | `service.name` resource attribute. |

```yaml
tracing:
  otlp_url: http://localhost:4318/v1/traces
  service_name: usine-eu
```

The orchestrator exports protobuf batches every five seconds (flushing on shutdown), tracing poll cycles, HTTP requests, runs, and attempts (SQL spans exclude parameter values, and worker harnesses export no spans). Add extra resource attributes with `OTEL_RESOURCE_ATTRIBUTES`.

Changes to `github`, `tracing`, `auth`, `supervisor_limits`, and `supervisor_image_pull_timeout_minutes` require an orchestrator restart. See [Revision application](/reference/configuration/config/#revision-application).

---
title: usine config
description: Configuration commands, revisions, entity names, and live application.
---

Run `usine config` commands from the instance folder to read and update `.usine/runtime.sqlite` directly, whether the orchestrator is running or stopped. Each command reads `.env` (see [Environment file](/reference/cli/#environment-file)). Revisions record a number, actor (**local admin** for CLI writes), UTC timestamp, optional message, and before-and-after entity values without creating Git commits.

## Export

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<folder>` | path | required | Destination folder for the configuration snapshot (created if needed). |

```sh
usine config export ./config-export
```

Replaces export files, deletes stale entity files, and excludes credentials, revision history, and loop pause state. See [Import and export format](/reference/configuration/import-export/).

## Import

| Argument or option | Type | Default | Description |
| --- | --- | --- | --- |
| `<folder>` | path | required | Complete configuration snapshot that replaces stored configuration. |
| `--message <text>` | string | omitted | Message recorded on the revision. |

```sh
usine config import ./config-export --message "Add the review loop"
```

Validates all entities, expressions, and references before writing one revision. Omitted entities are deleted, new loops start paused, unchanged snapshots save nothing, and stale revisions are rejected.

## Edit

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<kind>` | entity kind | required | Entity type from the table below. |
| `<name>` | entity identifier | required | Existing entity identifier, or the name of an installed plugin without an entry. |
| `EDITOR` | environment command | required | Editor command invoked with a temporary entity file. |

```sh
EDITOR=vi usine config edit settings instance
EDITOR=vi usine config edit loop widgets/start-dev
EDITOR=vi usine config edit plugin github
```

Validates the edited file on exit and saves one revision; unchanged content, a nonzero editor exit, validation errors, or concurrent edits save nothing. An entry of a plugin that another command replaces while the editor is open isn't saved either. For an installed plugin without an entry, `usine config edit plugin <name>` opens a new entry and saves it. For a bundled plugin without an entry, such as `github` by default, the command fails with `Unknown plugin github.`, so add the entry with `usine config export` and `usine config import`. To create or delete other entities, use the web UI or `usine config import`.

## Entity identifiers

| Kind | Identifier format | Description |
| --- | --- | --- |
| `settings` | `instance` | Singleton instance settings. |
| `repository` | `owner/name` | Managed repository in the registry. |
| `project` | project ID | Project membership and lanes. |
| `worker` | worker name | Worker connection and capacity. |
| `loop` | `project/loop` | Loop definition (an unambiguous short name is also accepted). |
| `agent` | agent name | Brain spec and persona. |
| `label` | `project/label` | Declared project label. |
| `binding` | binding name | Member role and scope. |
| `rule` | rule name | [Supervisor event rule](/guides/ask-the-supervisor/#start-turns-from-events). |
| `plugin` | plugin name | A plugin's package, secret variables, and settings. See [Plugins](/reference/configuration/plugins/). |

See [Reference](/reference/) for the schema of each entity.

## Log

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<kind> <name>` | entity key | all revisions | Filter history to one entity when both arguments are passed. |

```sh
usine config log
usine config log agent developer
```

Prints tab-separated revision number, actor, ISO 8601 UTC timestamp, and message in ascending order.

In the web UI, **Instance > Settings > History** displays all revisions with diffs and **Revert** controls, while `<Project> > Settings > History` lists revisions that changed that project, its loops, declared labels, repositories, project role bindings, or supervisor rules. Use **Filter** with an entity type and identifier (such as `widgets/start-dev` for a loop, `widgets/ready-for-agent` for a label, or `instance` for settings) to narrow the log, including deleted entities. Entity forms also support **Cmd+Enter** / **Ctrl+Enter** to save.

## Revision application

The running orchestrator watches the revision log and applies accepted changes live to new work. Running attempts keep their definitions, and open runs retain their submitted prompt and agent until retried with **Edit and retry** or **Retry with current agent**.

- **Live changes**: settings (except those below), labels, repositories, projects, loops, and agents apply immediately. A change of a plugin's settings or `secrets` mapping restarts that plugin only, after its settings check and preflight. Adding workers or capacity runs preflight without blocking to pull missing SSH attempt images (a follow-up preflight pulls missing images before scheduling work on that worker). Removing a worker stops new admissions while active attempts finish; all workers must share the running executor kind.
- **Retained connections**: SSH and Cloudflare connection changes apply to new work, while retained attempts keep their recovery connection records under `.usine/attempt-connections/` until finished.

These changes require an orchestrator restart:

| Change | Reason |
| --- | --- |
| `tracing` | Initializes the process-wide OTLP exporter. |
| `auth` | Initializes browser origin and trusted-proxy middleware. |
| `github` | Selects the GitHub identity of the runtime. |
| Adding or removing a plugin entry that names a `package`, or changing its `package` | usine loads plugin packages at startup. |
| `supervisor_limits`, `supervisor_image_pull_timeout_minutes` | Read during supervisor startup initialization. |
| Worker name or `kind` | Governs worker identities and executor selection. |
| Any `workers` change in setup mode | Requires runtime executor initialization. |
| Credentials, `.env`, port, canonical origin, or log level | Process startup inputs outside configuration revisions. |

The web UI rejects revisions that require a restart or fail preflight, and saves nothing (long-running saves show their active pipeline step, such as `worker-preflight`). A revision that requires a restart is refused with `configuration.restart_required`, which lists the changed `usine.yaml` fields in `data.fields`; the editor shows them under the refusal. CLI commands can write revisions that need a restart; restart the orchestrator or send `SIGHUP` to reread stored configuration.

## Stored configuration

When opening the configuration store, usine strips obsolete `coordinator`, `parent_model`, and `parent_effort` keys automatically, and moves `settings.poll_interval` and a top-level `webhooks` to the `github` plugin's entry in one revision (see [Moved keys](/reference/configuration/plugins/#moved-keys)).

Earlier versions translated some [reasoning efforts](/reference/configuration/agents/#reasoning-effort) before they sent them. The first time that this version opens the store, it replaces those efforts in agents, `decision` brains, and `settings.supervisor` with the value that the harness received, in one revision: `minimal` becomes `low` for Claude Code, and `off` becomes `none` for Codex and OpenCode. Stored runs and attempts keep the effort they started with.

It also moves the `effort` of agents, `decision` brains, and `settings.supervisor` under [`options`](/reference/configuration/agents/#options), in a second revision with the message `Moved the effort of each agent, decision brain, and supervisor under options, where usine reads it now`. usine refuses the earlier key everywhere else: in a configuration folder that you import, in the text of an edit, and in a revert to an earlier revision of an agent or the settings.

A stored loop that fails current schema rules (such as retired outcome labels or CI settings; see [Retired outcome labels](/reference/configuration/loops/#retired-outcome-labels) and [Retired CI handoff and CI labels](/reference/configuration/loops/#retired-ci-handoff-and-ci-labels)) is quarantined so other loops continue running. So is a stored loop that fails validation for any other reason, such as a trigger setting or a prompt expression that you saved while its plugin wasn't loaded and that the plugin rejects once it loads. Quarantined loops open no runs until you rewrite them in `<Project> > Loops` or via `usine config edit loop <project>/<loop>`, preserving their paused or active state once saved.

A stored supervisor rule that fails validation is kept in the same way. It shows **Not loaded** in **Instance > Settings** and starts no turn until you correct it or its plugin loads again.

## Exit status

| Status | Meaning |
| --- | --- |
| `0` | Command completed (including unchanged content, empty history, or help). |
| `1` | Invalid usage, editor error, validation error, stale revision, or storage error on stderr. |

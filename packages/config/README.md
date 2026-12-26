# @usine/config

`settings.max_factory_depth` limits `trigger.depth` on `usine.run` and `usine.need`. The ceiling defaults to 5. Lowering it quarantines stored loops that exceed it. The draft checker reports the problem at `trigger.depth`.

The loop parser validates `effects` against the plugin registry and checks endpoint names against the instance settings. `labelEffects` expands existing label declarations in memory. `loopOutcomes` reads either top-level outcome descriptions or `labels.outcomes`.

SSH `gateway.llm_providers` lists the slots of providers in the harness catalog, such as `anthropic-messages` and `openai-responses`, and refuses a slot that the catalog doesn't declare. Saved configurations and imports that name a provider by its ID, as before slots, decode to its slot; exports write slots. `ProviderApiKeys`, a provisioner's `api_keys`, maps a catalog provider ID, such as `anthropic` or `openai`, to the variable with its key, and refuses an unknown ID. A Cloudflare worker's `llm_providers` record names a catalog provider ID that takes an API key, such as `anthropic` or `openai`, and refuses another.

Stores versioned configuration and imports and exports the files of a [usine](https://github.com/basaltbytes/usine) instance folder. The [`usine.yaml`](https://docs.usine.dev/reference/configuration/usine-yaml/), [loop file](https://docs.usine.dev/reference/configuration/loop-files/), and [agent file](https://docs.usine.dev/reference/configuration/agent-files/) references describe every key.

- `usine.yaml`: schema version, the managed-repo registry, projects with their lanes and GitHub labels, settings, workers, plugin entries, and operator login.
- `projects/<project>/loops/*.md`: strict YAML frontmatter and a Markdown prompt. The parser type-checks trigger, approval, and priority conditions and every `{{ CEL expression }}` against the trigger's payload.
- `agents/*.md`: harness, model, effort, an optional decision brain, and persona. Parsing ignores the `coordinator`, `parent_model`, and `parent_effort` keys of earlier versions, in agent files and in `settings`. An effort is any text of 1 to 64 characters. Earlier versions translated some efforts for the harness, so the folder loader and, once per database, the SQLite store replace them with the value that the harness received: `minimal` with `low` for Claude Code, and `off` with `none` for Codex and OpenCode, in agents, decision brains, and `settings.supervisor`. The store records that it did so in the `usine_configuration_upgrades` table, so an effort saved later stays as written.

Each worker accepts `paused` (default `false`), which keeps new attempts off the worker while its running attempts finish. Encoding omits `paused: false`, so exports of unpaused workers stay unchanged.

`updateYaml` and `updateFrontmatter` change one path in the YAML tree and keep comments, key order, and the Markdown body. Files use snake_case keys (`ci_poll_interval`, `max_concurrent_attempts`); decoded types use camelCase (`ciPollInterval`, `maxConcurrentAttempts`). The schema does the rename, so edits keep snake_case.

Agent files and agent configuration values validate their harness ID against `@usine/agents/harness`. An unregistered ID fails schema validation before the agent enters the roster. Configuration import and edits also check each coding-agent brain against every configured worker through `admitBrain`. Unsupported placements or credential routes, and a model that names a provider the harness doesn't list or no model after its provider, reject the configuration with the agent, worker, role, and the reason from the role or the harness descriptor. A stored configuration refused only for such a model still loads, because earlier versions saved it: the agent fails worker preflight, and saves are refused until its model or harness changes.

`settings.supervisor_persona` is optional, nonblank Markdown. It decodes to `Settings.supervisorPersona` and shares the revision history of the instance settings.

`settings.supervisor_limits` accepts positive, possibly fractional `cpus`. The remaining values are integers: `memory_mib` must be at least 256, `pids` at least 64, and `tmpfs_size_mib`, `conversation_size_mib`, `model_request_mib` and `protocol_frame_mib` at least 1. Decoded `Settings.supervisorLimits` uses camelCase fields. Omission preserves the default limits in `SupervisorLimits`; it does not disable protection. See the [settings reference](https://docs.usine.dev/reference/configuration/settings/#host-limits) for defaults and storage prerequisites.

## Agent tools

A loop lists plugin tools by name or as `{ use, with }`. `ConfigParser` checks each entry against the registered tools, including stream restrictions and bounds. For a bare name the plugin’s bounds schema must accept `{}`. Missing plugins quarantine affected loops. Older stored loops decode with an empty list and a `tool_budget` of 200 calls per attempt.

## Work repository

A loop's optional `repository` holds a registered name or `{ expression: <CEL> }`. The parser checks the expression in the trigger stream's environment. Streams without repository scope require this field. Loops that post a `check` must omit it.

`commit` rejects a schedule loop that sets `repository` and matches more than one repository in its project. It checks the loop's selector against the proposed configuration, including changes to project membership.

## Labels and lanes

A project declares the labels that its loops and lanes use, in `Project.labels`. usine creates a project's missing labels in the project's repositories and never edits or deletes labels. Two projects can declare the same name, and a repository in no project gets none (`labelsForRepository` in `/project`):

```yaml
projects:
  - id: widgets
    name: Widgets
    repositories: [acme/widgets]
    labels:
      - name: ready-for-agent
        color: a2eeef
        description: Ready for an agent to claim
      - name: ready-for-review
```

The configuration store keeps each declaration as a `label` entity named `project/label`, and the `project` entity has no `labels`; `configurationEntities` and `validateConfiguration` convert between the two. Removing a project removes its labels in the same revision. A top-level `labels` key with entries in `usine.yaml`, which earlier versions read, fails parsing with `INSTANCE_LABELS_MESSAGE`, or `VERSION_1_LABELS_MESSAGE` in a version 1 file; an empty list is dropped. When the SQLite store opens a database with instance labels, `label` entities whose identifier is their name (`isInstanceLabel`), `projectLabelUpgrade` copies each into every project whose lanes or loops use it, or into every project when none does, and removes it. A label that validated lanes or loops use is also copied into the project of a quarantined loop that names it in its trigger lists, label changes, `ci` settings, or condition; a quarantined loop never narrows a label that nothing validated uses. A version 1 store keeps its instance labels, out of the snapshot, until the commit that takes it to version 2, which moves them in the same revision; a configuration without projects loses them. The revision has no actor and one change for each entity (`mergedChanges`): the copy of `x` into project `alpha` replaces an instance label named `alpha/x`, whose own copies are `<project>/alpha/x`. When the configuration is invalid without the labels, the store keeps them and each read fails with `UNMOVED_LABEL_MESSAGE`. `replay` skips the changes of instance labels in older revisions, and `commit` refuses new ones.

A label that the project of a lane or loop doesn't declare, in a lane source, a trigger's `label` or `without` list, a trigger expression string literal, or a loop's `labels`, including its outcomes, adds a non-blocking entry to `LoadedInstance.warnings`. Prompt prose isn't checked. A schedule loop with `labels` fails schema validation.

Each project owns an ordered list of registered repositories and one lane map. A repository belongs to at most one project. A registered repository without a project has no board and runs no loops. Label lanes match by name in every member repository, and polling creates missing lane labels.

For example:

```yaml
version: 2
repos:
  - name: acme/widget
  - name: acme/widget-api
projects:
  - id: widget
    name: Widget
    repositories: [acme/widget, acme/widget-api]
    lanes:
      - name: Ready
        sources:
          - label: ready-for-agent
      - name: In review
        sources:
          - label: ready-for-review
          - state: pr-open
```

`isSettledItemState` reports the settled states, `issue-closed`, `pr-closed`, and `pr-merged`; the board places such an item by state alone, whatever its labels. A project without a lane map gets proposed lanes from the labels that polling finds.

Issue and pull request conditions can inspect
`item.labelEvents["ready-for-agent"].actor.login`, `.actor.type`, and `.createdAt`.
Set `approval` to a boolean CEL condition to gate App-set labels and accept human-set labels.
`true` requires approval; `false` permits an automatic start. Missing data or an evaluation
error requires approval and logs a warning;
see the [expressions reference](https://docs.usine.dev/reference/configuration/expressions/#label-actors).

Loops can set `labels` with the label changes that usine applies to the run's item: `on_start`, `on_question`, and `on_blocked`, each a `LoopLabelChange` (`@usine/core/loop`) with `add` and `remove` lists that default to empty, and `outcomes`, the run's named successful ends (`LoopOutcomes`), each with a required `when` and its own `add` and `remove`. `LoopFile.labels` holds the decoded `LoopLabels`, `None` when the key is absent; import and export use snake_case keys. A change that adds and removes the same label, ignoring case, fails schema validation at its `remove` list. An outcome that adds and removes the same label fails at its `remove` list, a loop with `ci` and `outcomes` fails at `labels.outcomes`, and an empty `outcomes` map fails. `labelChangeAt(labels, moment)` returns the change for a `LoopStageMoment`, and `declaredLabelNames(labels)` every changed label once, outcomes included. See [Loops](https://docs.usine.dev/reference/configuration/loops/#label-changes).

A loop that still sets `outcome_labels` to a non-empty list, as authored or as stored, fails validation with `RETIRED_OUTCOME_LABELS_MESSAGE` (`@usine/config/parser`), which names `labels.outcomes`. The SQLite configuration store quarantines such a stored loop when it reads the configuration, so the other loops load. Parsing drops an empty `outcome_labels`, which earlier versions exported for every loop, with a warning, and the store removes an empty stored `outcomeLabels` in one recorded revision when it opens.

## Streams and triggers

The parser defaults `item` to `exclusive` for item streams. Set `item: shared` when the loop leaves the branch unchanged. Streams with `subject: none` reject either value at `item`.

A loop's trigger (`Trigger` in `/stream`) names the stream it listens to in `on`, such as `github.issue`, `github.pr`, or `schedule`. `if`, `label`, `without`, and `backfill` are the core's keys, and every other key of the trigger is a setting of the stream, which the trigger keeps in `settings` and writes back beside the core's keys. `label` is one name or a list of which the item needs one, and `without` a list of which it needs none; `triggerCondition` returns `if` as an `Option`, and `triggerLabelMatch` compares an item's label names with both lists, ignoring case, and says whether the item matched or which list rejected it. The earlier names `issue` and `pr` decode as `github.issue` and `github.pr` (`STREAM_ALIASES`), and encoding writes the new names.

Parsing has two phases. The first checks the structure and the label lists of a loop with no registry: a label in both lists fails it. `parseLoopDraft`, `LoopFile`, and its JSON form use only this phase. The second runs in `ConfigParser`, whose layer requires `StreamCatalog`, the stream descriptors that loops can listen to (`StreamCatalog.make` fails with `DuplicateStreamError` for two descriptors with one name). It fails a loop on a stream that isn't in the catalog at `trigger.on`, listing the registered names, decodes the settings with the descriptor's schema, failing an extra key at `trigger.<key>`, and applies the descriptor's flags: `if` is required on a `condition: "required"` stream and `if` or `label` on an `unless-labels` one, `labels: false` refuses `label` and `without`, `subject: "none"` refuses `backfill`, and `loopKeys` and `pullRequest` decide where `labels`, `ci`, `check`, `labels.on_green`, and outcomes under a CI policy are allowed. CEL expressions are checked against the descriptor's environment and the core's `repo` (`loopEnvironment` in `/payload-slices`). The configuration store quarantines a stored loop on an unregistered stream, as the instance folder quarantines such a loop file.

## Plugins

`plugins` in `usine.yaml` is a table keyed by plugin name (`PluginEntries` in `/plugin`). Each entry is a `PluginEntry`: `package`, the npm package installed in the instance folder, `None` for a plugin bundled with the server; `secrets`, the environment variable of each secret by `SecretId`, never a value; and `settings`, every other key, written directly under the plugin's name. `PluginEntryFromYaml` splits and joins the core's keys (`CORE_ENTRY_KEYS`) and the settings, and writes no `secrets` for an entry that maps none.

`ConfigParser` checks each entry against the `PluginCatalog` reference, the settings schemas and secrets of the plugins whose manifests the server holds (`KnownPlugins`), with `pluginEntryProblems`: settings that the schema doesn't decode or a key that it doesn't declare, such as `enabled`; a required secret that isn't mapped, or one that the manifest doesn't declare; a `package` on a bundled plugin; and an entry without one for a plugin that isn't bundled. Each problem is at `plugins.<name>.<path>`. The catalog is empty by default, and an entry of a plugin that the catalog doesn't hold is kept as written. A loop on a stream of a plugin that isn't loaded is quarantined. `declaredPluginEntries` reads the `plugins` table of `usine.yaml` without validating the rest, and `storedPluginEntities` (`/sqlite`) reads the stored entries, both for the server's plugin loader, which runs before the parser.

The configuration store keeps each entry as a `plugin` entity named after the plugin. The GitHub plugin's settings are in its entry: `settings.poll_interval` and a top-level `webhooks` fail parsing with `MOVED_POLL_INTERVAL_MESSAGE` and `MOVED_WEBHOOKS_MESSAGE`, which name `plugins.github.poll_interval`, `settings.ci_poll_interval`, `plugins.github.webhooks`, and `plugins.github.secrets.webhook_secret`. When the SQLite store opens a configuration that holds them, the stored-configuration upgrade copies `settings.poll_interval` to `plugins.github.poll_interval` and `settings.ci_poll_interval`, moves `webhooks` to `plugins.github.webhooks`, and maps `webhook_secret` to `USINE_GITHUB_WEBHOOK_SECRET` in `endpoint` mode, in one revision; `replay` moves them in older revisions the same way. `personalIdentityRefusal` checks only the workers of a personal identity; the GitHub plugin's settings check refuses its webhooks.

Plugin drafts round-trip between YAML and form values through `PluginEntryFromYaml`. The draft check validates package names and secret environment variable names and preserves plugin-specific settings.

## Settings and workers

`settings.ci_poll_interval` (default 60) is the number of seconds between two reconciliations of CI by the core. `settings.max_children` (default 4) limits the child sessions, sequential and concurrent, that one attempt can start. Without a `workers` key, the parser adds a local worker named `local` that runs one attempt at a time. A worker's `kind` (`local`, `exe.dev`, or `ssh`) selects its executor. An SSH worker's `container` (`WorkerContainer`) sets the image and the `cpus`, `memory_mib`, and `pids` limits of each attempt container; each limit is optional, and the executor derives an unset one from the machine at preflight. `tmpfs_size_mib` sets the capacity of `/dev/shm` in MiB, 2048 by default, and `shm_size_mib` overrides it. The capacity is capped at the container memory limit. Neither limits `/tmp`, which is on the worker's disk. An SSH worker's `min_free_disk_gib` sets the free disk space in GiB that its machine needs before an attempt starts; the executor defaults it to 10, and `0` turns the check off.

Issue and pull request loops accept `max_cycles`, a positive integer (default 3): the number of charged runs per loop and item between operator resets. Outcomes accept a boolean `charge` (default `true`). A successful outcome with `charge: false` qualifies for a refund. Each loop can refund three cycles per item between resets, including CI fixes and, on a loop with `ci`, runs that only merge the base branch. The first admission past `max_cycles` blocks runs from every loop on the item. Schedule loops are exempt. See [Write review and fix loops](https://docs.usine.dev/guides/review-fix-loops/).

A loop's optional `priority` (`LoopFile.priority`, `LoopPriority`) accepts a safe integer or a CEL expression returning `int`. `evaluateLoopPriority` evaluates it over the supplied item and repository context and returns a `PriorityValue`, defaulting to zero. Higher values go first; ties use lane rank and event arrival. The parser checks priority expressions against the trigger stream. See [Loop files](https://docs.usine.dev/reference/configuration/loop-files/#priority).

## Load an instance

`InstanceFolder.load` takes an `InstanceDirectory` (`@usine/core/instance`) and returns one atomic `LoadedInstance` snapshot:

- An invalid `usine.yaml` fails the load with `FactoryConfigError`.
- An invalid loop goes to `quarantinedLoops` with a `ConfigFileError` naming the file and stage. Valid loops still load.
- Invalid agents go to `invalidAgents`, and loops that use them are quarantined.
- Non-blocking reference diagnostics go to `warnings`.

`ConfigError` is the union of both errors. The `LoadedInstance` constructor enforces that every loop references a rostered agent and registered selector entries.

## Imports

Subpaths: `/factory` (settings and registry), `/board` (lanes), `/project` (project schema, loop scope, migration, and unique short-name resolution), `/label` (declared labels; label names come from `@usine/core/label`), `/loop`, `/stream` (the generic trigger and the stream catalog), `/plugin` (plugin entries), `/agent`, `/selector` (schema and matching), `/instance` (`LoadedInstance` and warnings), and `/file` (file paths and loading failures). Shared identities and agent personas come from `@usine/core`.

`InstanceFolder` (`/instance-folder`) and `ConfigParser` (`/parser`) are Effect services. `InstanceFolder.layer` needs `FileSystem.FileSystem` and `Path.Path`; `ConfigParser.layer` needs `ExpressionEngine` from `@usine/expression/expression-engine`.

The 0.x APIs can change between minor releases.

For a global server installation managed by systemd, `settings.upgrade_channel` selects `latest` (default) or `next`. `settings.upgrade_mode` selects `off`, `propose` (default), or `automatic`. Committed configuration revisions apply both settings; automatic mode waits for admitted attempts to finish before upgrading.

`settings.output_retention_days` is the number of days after an item closes or merges before the orchestrator deletes the content of its step outputs. Without it, `outputRetentionDays` is `None` and nothing is deleted.

`settings.web_pages` selects the pages of the web UI: `all` (default) or `essential`, exported as `WebPages` from `/factory`, which re-exports it from `@usine/core/configuration`. It changes presentation only; see the [settings reference](https://docs.usine.dev/reference/configuration/settings/#web-pages).

## Configuration revisions

`ConfigurationStore` from `/configuration` reads the current `Configuration`, lists revisions (optionally by entity), reads one revision, commits changes with an expected revision number, and streams revisions after a supplied number. A `ConfigurationRevision` records the actor, time, optional message, and before and after values for settings, workers, repositories, projects (including lanes), labels, loops, agents, role bindings, and plugin entries. The actor is optional for instances without an `operator` value.

Revision changes record order only for workers, because worker order determines scheduling preference. A change's optional `position` is a zero-based index in the resulting worker list. The diff detects moves by comparing the relative order of workers present in both configurations. Adding or removing an entity leaves unrelated entities out of the revision; reordering repositories, labels, loops, or agents produces no changes.

Historical revisions that record positions in the combined entity list require conversion to worker-relative positions before replay through `commit`. Stored configuration snapshots remain readable.

`commit(parser, current, expected, changes, metadata)` performs deterministic validation without filesystem, database, or clock services. Supply the parser explicitly with `makeConfigParser(makeExpressionEngine())`, and supply the actor and time. It returns the new configuration and revision or `StaleRevision` or `ConfigurationInvalid`. Validation uses the file schemas, CEL checks, and reference checks. `ConfigurationInvalid.problems` contains the errors collected across the candidate.

Use `storedUpgradeChannel` from `@usine/config/sqlite` with a read-only `SqlClient` to check the instance's upgrade channel without running migrations or loading plugins. It returns `latest` when the settings omit the channel and fails with `ConfigurationStoreError` when it can't read the stored settings.

`memoryConfigurationLayer` from `/memory` uses a `Ref`. `sqliteConfigurationLayer` from `/sqlite` requires `SqlClient` and `ConfigParser`; the application supplies the connection. SQLite commits update the revision log and entity rows in one transaction. The Drizzle schema and migrations are in this package, with their own `usine_configuration_migrations` ledger. Run `pnpm db:generate` after changing the schema; the command embeds the generated SQL so the adapter needs no filesystem or Node driver. Revision streams poll the durable log every 500 ms while idle, including commits from other processes.

`ConfigurationFolder` from `/folder-codec` imports a folder strictly and exports the current format. It rejects invalid configuration as a whole, including invalid loop and agent files. `InstanceFolder.load` remains the permissive inspection API for callers that need quarantine diagnostics. Export writes complete YAML and Markdown files; it does not preserve YAML comments and removes stale Markdown entity files in the destination. It does not export secrets or loop pause state.

Entity values use schema encoding with parser defaults applied. Exporting and importing unchanged configuration produces an empty diff. Diffs compare the relative order of retained entities, so adding or removing a worker does not mark later entities as changed. Reordering workers records their changed preference order.

Boat workers accept a gateway with `provisioner.snapshot` and `provisioner.tailnet`. The tailnet settings contain the gateway address and OAuth environment-variable names; parsing rejects a gateway without both settings. See the [provisioned-worker guide](https://docs.usine.dev/guides/add-a-provisioned-worker/#gateway-subscriptions-over-tailscale).

Long-lived SSH workers already on Tailscale accept `tailnet: { gateway_address: 100.64.0.2 }` with a `gateway` and `destination`. These settings contain no OAuth variables and are rejected with a provisioner. Boat retains its separate `provisioner.tailnet` settings.

`Configuration.actor` returns the configured operator login for revision attribution. Schema errors include structured `details` with field paths and messages. Configuration validation associates problems in workers, repositories, and labels with their entity keys; a problem of a project's list of labels, such as a duplicate name, names the project.

`revertConfiguration(parser, target, history, current)` computes reverse changes from the revision log, restoring workers relative to surviving workers in the current snapshot. It preserves unrelated changes and returns `ConfigurationRevertBlocked` with the entity keys changed by later revisions. Commit the returned changes with the expected current revision to prevent a concurrent write from being overwritten.

Both SSH provisioners accept `timings` with `ssh_wait`, `creation_backoff_min`, `creation_backoff_max`, and `machine_check_interval`, in positive whole seconds. Parsing defaults them to 600, 30, 600, and 86400 and rejects reversed backoff bounds.

`parseConfigurationForm(key, text)` and `validateConfigurationForm(key, value)` from `/folder-codec` support role binding, agent, worker, project, repository, and settings forms. Binding drafts preserve the numeric GitHub member identity and tagged scope, and validation enforces the role and scope combination. Project drafts preserve repository order and lane sources; saving validates nonempty membership and lane constraints. Repository form drafts omit project lanes. They use the entity schemas and return `ConfigFileError` with field paths. Agent drafts use the JSON codec of `AgentFile`; other drafts use the export-format keys. `WorkerFromYaml` from `/factory` exposes the worker schema with snake_case keys and cross-field checks. `ManagedRepoFromYaml` from `/factory` and `ProjectFromYaml` from `/project` do the same for a registry entry, whose `merge_method` names the method that usine merges its pull requests with, and for a project, whose `release_branches` lists the head branch patterns of release pull requests, which usine never merges.

`formatConfigurationForm(key, value)` writes form JSON as the entity's file, like `formatConfigurationEntity`, but accepts a value that the form schema refuses, so that a half-edited form can switch to text. `checkConfigurationDraft(key, value)` and `parseConfigurationDraft(key, text)` check a draft as `validateConfigurationForm` and `parseConfigurationForm` do, and a label's against the declared label schema, since a label has no form.

Loop form drafts use `parseConfigurationForm` and `validateConfigurationForm` from `/folder-codec`. They preserve the loop's JSON representation while expressions are incomplete. Saving checks the schema, CEL expressions, prompt interpolations, and references. Expression diagnostics include the field path, expression, and a zero-based position when the CEL checker provides one.

## Schemas owned by `@usine/core`

The schemas that clients read are declared in `@usine/core`, and this package re-exports them from their former subpaths: the lane vocabulary (`LaneName`, `LaneItemState`, `LaneSource`, `SettledItemState`) and `Project` with `Lanes` from `/board` and `/project`; `ConfigurationEntityKey`, `ConfigurationEntityId`, `ConfigurationEntityKind`, and `ConfigurationRevisionNumber` from `/configuration`; `ConfigFileError`, `ConfigProblem`, `FileStage`, and `InstancePath` from `/file`; `LoopFileName`, `PriorityValue`, `LoopApproval`, `LoopPriority`, and `PromptTemplate` from `/loop`; `RegistryTag` and `WebPages` from `/factory`; and `DeclaredLabel`, `DeclaredLabels`, and `GitHubLabelColor` from `/label`.

## Project migration

Configuration version 2 stores projects separately from the repository registry. Loops use `project/loop` identities; a short name resolves while it is unique across projects. Selectors narrow the repositories within the owning project.

`migrateProjects` converts version 1 snapshots to one project per registered repository and copies each loop into every project whose repository its selector matched. `ConfigurationFolder.import` accepts the legacy `loops/*.md` layout and converts it. Export writes a `projects` block in `usine.yaml` and `projects/<project>/loops/*.md`. Historical version 1 revisions remain readable. A version 2 store rejects a downgrade to version 1; import legacy files to convert their contents instead.

## Test storage

The SQLite reopen test in [the configuration store suite](test/configuration/store.test.ts) uses the shared [SQLite fixture directory helper](../../tooling/test/sqlite.mts). The adapter contract tests use in-memory databases.

See [Development](../../CONTRIBUTING.md#development) for temporary storage selection and worker concurrency.

The top-level `auth.origins` list defaults to empty. A `ClientOrigin` is a `UiOrigin` or an `AppOrigin`. An app origin such as `myapp://client` uses a lowercase scheme and host, with an optional port. It permits Bearer requests only. `UiOrigin`, exported from `@usine/config/factory`, accepts exact HTTPS origins and HTTP origins on loopback, without credentials, paths, queries, or fragments. The server also allows its canonical `--origin` or `USINE_ORIGIN`. The `auth.trusted_proxies` list names the reverse proxy networks, in CIDR notation, whose `X-Forwarded-For` header gives the client address for sign-in rate limits; it defaults to an empty list, and the YAML boundary maps it to `trustedProxies`. Each entry decodes to an `IpNetwork`, and an address with host bits set is refused. Authentication settings are stored with instance settings; changes require a server restart.

SSH provisioners accept optional `reuse: { attempts: 5, max_age: 2h }` for Hetzner and Boat. Both limits are required; omitting `reuse` keeps one machine per attempt. Reuse requires Docker. The YAML boundary maps `max_age` to the domain field `maxAge`.

## Access control

Role bindings are named `binding` configuration entities with revision history. Admin roles require instance scope; other roles require an existing project. Import and export preserve bindings.

## CI policy

A loop can set `ci: { fix_loop: widgets/fix, timeout_seconds: 3600 }` to require CI after a successful push. `LoopFile.ci` contains the decoded `CiPolicy`, which a trigger event records; import and export use snake_case keys. The timeout must be an integer from 1 to 86,400 seconds.

`labels.on_green` declares the label changes to apply when CI passes, as a `LoopGreenLabels`: `add` and `remove` change the run's item, and `pull_request` changes the pull request whose CI passed. Every list defaults to empty. An issue or pull request loop with `ci` must declare it, a loop without `ci` can't, and a pull request loop can't set `pull_request`; each rule fails with a schema error at its field path. `declaredLabelNames` includes its labels. See [Loops](https://docs.usine.dev/reference/configuration/loops/#labels-when-ci-passes) and [CI waits](https://docs.usine.dev/guides/review-fix-loops/#ci-outcomes).

A loop file or stored loop with `on_green` in its `ci` settings, which earlier versions read, fails validation with `RETIRED_CI_ON_GREEN_MESSAGE`, which names `labels.on_green`. When the SQLite store opens, `retiredLoops` quarantines such a stored loop, and a stored item loop with `ci` and no `labels.on_green`, with `CI_WITHOUT_GREEN_LABELS_MESSAGE`, so the other loops run.

`QuarantinedLoop` is a `QuarantinedLoopFile`, a loop file that failed to load, or a `QuarantinedStoredLoop`, which keeps the stored loop's `ConfigurationEntity`. `quarantinedStoredLoops` returns the stored ones, `storedEntities` returns the loaded entities and these stored loops, and `formatQuarantinedLoop` (`/folder-codec`) writes a stored loop as its loop file without the rules that quarantined it, keys that usine no longer reads included, or as YAML of its stored JSON when a field doesn't decode. `commit` and `replay` treat a quarantined stored loop as the current value of its key: a change to it must state the stored value as `before`, and the revision records it. The quarantined loops that no change replaces stay quarantined and out of validation.

## Schema contracts

Configuration records use nominal Schema brands. `configurationEntities`, `formatAgent`, and `formatLoop` are pure functions over validated values. Configuration operations report decoding failures through `ConfigurationInvalid` or `ConfigFileError`.

Run `pnpm --filter @usine/config check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

SSH workers accept `provisioner.provider: boxd`, a required snapshot, an optional size assertion as `<vcpu>x<GiB>` that preflight compares with the snapshot, an optional region id, isolation (default enabled), an optional egress allowlist, and optional gateway tailnet settings. A boxd worker ignores `reuse`, since boxd restores each attempt's machine in under a second; a stored worker that sets it, as earlier releases allowed, still loads, and preflight warns about it. A boxd worker ignores `identity_file`, since usine runs its commands through boxd's `Exec` API with the API key; a stored worker that sets it, as earlier releases required, still loads. Behind a gateway, an egress allowlist must include `*.tailscale.com` and must not admit GitHub or the API and login hosts of a provider whose credential the gateway holds.

`settings.supervisor_image_pull_timeout_minutes` optionally bounds each supervisor image pull in positive whole minutes. Omit it to allow slow downloads to finish. Changes take effect after restarting the orchestrator.

## Supervisor event rules

The `rules` list in `usine.yaml` defaults to empty. Each `SupervisorRule` becomes a separate `rule` entity. Save it paused before enabling it in another revision. A rule uses a loop's stream, CEL condition and optional repository selector. Its revision records the authenticated saver separately from exported configuration.

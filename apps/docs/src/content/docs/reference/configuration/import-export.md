---
title: Import and export format
description: YAML and Markdown serialization for configuration snapshots and entity editing.
---

Stored configuration in `.usine/runtime.sqlite` is authoritative. Use `usine config export <folder>` to export a snapshot as files and `usine config import <folder>` to replace stored configuration from a folder. Editing exported files has no effect until you import them.

## Folder layout

| Path | Format | Default | Description |
| --- | --- | --- | --- |
| `usine.yaml` | YAML document | required | Instance settings, registry, projects (with lanes and declared labels), workers, plugin entries, and role bindings. |
| `projects/<project>/loops/<loop>.md` | Markdown with YAML frontmatter | no loops | One loop in the project. |
| `agents/<agent>.md` | Markdown with YAML frontmatter | empty directory | One agent's brain spec and persona. |

```text
config-export/
  usine.yaml
  agents/
    developer.md
  projects/
    widgets/
      loops/
        start-dev.md
```

Agent and loop names use lowercase kebab-case (`a-z`, `0-9`, single hyphens), and loop IDs take the form `<project>/<loop>`. The `agents/` directory must exist; projects with no loops can omit `loops/`.

`usine config import` validates the entire folder and writes one revision (removing entities omitted from the folder, starting new loops paused, and skipping unchanged imports). `usine config export` replaces exported files, deletes stale agent and loop files, omits comments, and excludes credentials, revision history, and pause state (use [Back up instance state](/guides/back-up-instance-state/) for backups).

The export leaves out the loops and supervisor rules that aren't loaded, such as those of a [plugin that isn't loaded](/reference/configuration/plugins/), and names them after the `Exported` line:

```text
Exported revision 7 to /home/usine/factory/config-export.
Not exported: loop main/triage-sentry, rule sentry-errors.
```

An instance created from the folder lacks them. An import into the same instance keeps them only while they aren't loaded. Once they load again, such as after you repair the plugin, an import of this folder removes them: export the configuration again first.

## Settings and collections

`usine.yaml` uses `snake_case` keys:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | `2` | required | Configuration format version. |
| `settings` | [Settings](/reference/configuration/settings/) | `{}` | CI reads, attempt limits, supervisor settings, upgrade policy, and web UI pages (`all` or `essential`). |
| `operator` | GitHub login | omitted | Login used for initial enrollment. |
| `github` | [GitHub identity](/reference/configuration/settings/#github-identity) | `{ identity: app }` | Whether usine acts on GitHub as its GitHub App or as your own account. |
| `auth` | auth settings | `{ origins: [], trusted_proxies: [] }` | Extra browser origins and trusted reverse proxies. |
| `tracing` | tracing settings | omitted | OTLP span export settings. |
| `repos` | list of registry entries | required | Managed repositories and selector tags. |
| `projects` | list of projects | `[]` | Project membership, lanes, and declared labels. |
| `workers` | non-empty list of workers | one local worker | Ordered worker definitions. |
| `bindings` | list of role bindings | `[]` | Member roles on the instance or a project. |
| `rules` | list of [supervisor rules](/guides/ask-the-supervisor/#start-turns-from-events) | `[]` | Import new rules paused. Resume each rule as a signed-in member. |
| `plugins` | table of [plugin entries](/reference/configuration/plugins/) | `{}` | Each plugin's package, secret variables, and settings, keyed by plugin name. The bundled `github` and `schedule` plugins run with their defaults without an entry. |

The smallest valid `usine.yaml` is `version: 2` with `repos: []`. Complete example:

```yaml title="usine.yaml"
version: 2
settings:
  ci_poll_interval: 60
  max_children: 4
repos:
  - name: acme/widgets
    tags: [web]
projects:
  - id: widgets
    name: Widgets
    repositories: [acme/widgets]
    lanes:
      - name: Ready
        sources: [{ label: ready-for-agent }]
      - name: Review
        sources: [{ label: ready-for-review }]
    labels:
      - name: ready-for-agent
        color: "0e8a16"
      - name: ready-for-review
workers:
  - name: local
    kind: local
    max_concurrent_attempts: 1
plugins:
  github:
    poll_interval: 60
```

Quote hex label colors (such as `"0e8a16"`). A repository belongs to at most one project, and each project declares its own `labels` (a top-level `labels` key with entries fails import; move labels into each project's `labels` list). See [Settings](/reference/configuration/settings/), [Projects and registry](/reference/configuration/projects/), [Workers](/reference/configuration/workers/), [Plugins](/reference/configuration/plugins/), and [Access](/reference/access/) for detailed schemas.

## Loop Markdown

A loop file uses `---` YAML frontmatter followed by a non-blank Markdown prompt template (LF or CRLF line endings). The filename provides the loop name, and its parent directory provides the project ID. Frontmatter fields include `trigger`, `selector`, `approval`, `labels`, `max_cycles`, `permissions`, `priority`, `check`, and `ci` (see [Loops](/reference/configuration/loops/)).

```markdown title="projects/widgets/loops/start-dev.md"
---
trigger:
  on: github.issue
  label: ready-for-agent
  if: item.state == "OPEN"
labels:
  on_start:
    remove: [ready-for-agent]
approval: required
agent: developer
step: implement
max_cycles: 3
permissions: write
---
Complete issue {{ item.number }}: {{ item.title }}.
Open a pull request that closes the issue.
Run the repository checks and push. Do not merge.
```

Schedule loop example:

```markdown title="projects/widgets/loops/weekly-dependencies.md"
---
trigger:
  on: schedule
  cron: "0 6 * * 1"
  tz: Europe/Paris
  if: "true"
agent: developer
---
Check {{ repo.name }} for outdated dependencies at {{ item.tick.scheduledAtLocal }}.
Open one pull request with passing checks. Do not merge.
```

Quote cron expressions and CEL strings that contain YAML punctuation. Loops must reference an existing agent, and selectors can only narrow the project's repositories. Schedule loops cannot set `labels`, `trigger.label`, or `trigger.without`, and issue loops with a `ci` policy cannot declare `labels.outcomes` (pull request loops with `ci` can). A single trigger label serializes as a scalar string. See [Retired outcome labels](/reference/configuration/loops/#retired-outcome-labels) for legacy loop validation errors.

## Agent Markdown

Agent files use `---` YAML frontmatter followed by a non-blank persona body, with the filename as the agent name. See [Agents](/reference/configuration/agents/) for fields and harness requirements.

```markdown title="agents/developer.md"
---
harness: codex
model: gpt-6-astra
options:
  effort: medium
---
Complete one repository task at a time. Follow the repository instructions.
Run the required checks, push the branch, and record blockers on the item.
Do not merge pull requests.
```

## Entity editing

`usine config edit` opens one entity without an enclosing collection (one worker object, one project object, one plugin entry, or a loop/agent Markdown file; `settings instance` contains `version`, `settings`, `operator`, `github`, `auth`, and `tracing`):

```sh
usine config export ./config-export
usine config import ./config-export --message "Apply reviewed configuration"
EDITOR=vi usine config edit loop widgets/start-dev
usine config log loop widgets/start-dev
```

On the first start with empty configuration tables, `usine up` imports bootstrap files in this layout (or creates empty configuration if none exist); later starts read `.usine/runtime.sqlite`. See [`usine config`](/reference/configuration/config/) for revision application and exit codes.

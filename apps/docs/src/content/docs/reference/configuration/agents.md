---
title: Agents
description: Agent harnesses, models, reasoning effort, decision brains, personas, and preflight requirements.
---

Manage agents in **Instance > Agents**, or edit one with `usine config edit agent developer`. An agent pairs a brain spec with standing instructions (persona) and is referenced by loops. Saved edits apply to new runs after preflight; use **Retry with current agent** or **Edit and retry** to apply updates to a failed run.

Supported harness IDs in the catalog are `antigravity`, `claude`, `codex`, `opencode`, and `pi`.

## Agent

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| name | kebab-case string | required | Unique instance-level agent name. |
| `harness` | `antigravity`, `claude`, `codex`, `opencode`, or `pi` | required | Coding-agent harness used for child sessions. |
| `model` | non-blank string | required | Model ID for the harness (`provider/model` for Pi, such as `google/gemini-4-neon`, and for non-OpenAI OpenCode providers; see [OpenCode children](#opencode-children)). Unsupported models fail after one attempt; see [Unsupported models](/guides/retry-a-run/#unsupported-models). |
| `options` | map of option ID to text, `true`, or `false` | none | Options for the harness and the model. See [Options](#options). |
| `decision` | `{ model, options }` | omitted | Optional decision brain on the same harness for evaluating child reports. See [Coordinator](#coordinator). |
| `workers` | non-empty unique list of worker names | all configured workers | Optional subset of configured workers eligible to run this agent. A loop's `workers` restrict its runs further. See [Worker targeting](/reference/configuration/loops/#worker-targeting). |
| persona | non-blank Markdown | required | Standing instructions sent with every child prompt. |

usine ignores obsolete `coordinator`, `parent_model`, and `parent_effort` keys and removes them from stored agents; see [Stored configuration](/reference/configuration/config/#stored-configuration).

```text
Complete one repository task at a time. Follow the repository instructions.
Run the required checks, push the branch, and record blockers on the item.
Do not merge pull requests.
```

### Options

`options` has the values that the harness gets for the agent's model, by option ID:

```yaml
options:
  effort: medium
```

Every option is optional. An option that you leave out has the default of the harness: usine sends nothing for it.

`options.effort` is text of 1 to 64 characters. See [Reasoning effort](#reasoning-effort).

usine keeps any other option and doesn't check it against the [model catalog](/reference/configuration/models/). No harness uses another option yet: usine ignores it, and logs one line that names the option and the harness when a session starts.

`decision` has its own `options`, with the same rules. It doesn't inherit those of the agent.

Versions before 0.11 had `effort` in place of `options`. usine moved the stored ones, and refuses an agent file that still has the key with a message that shows the new form. See [Stored configuration](/reference/configuration/config/#stored-configuration).

### Reasoning effort

usine passes `options.effort` and `decision.options.effort` to the harness as written, without a list of allowed values. The values that work depend on the harness, its version, and the model, so a level that a new harness version adds works without a usine upgrade. The web and desktop apps suggest the values that the [model catalog](/reference/configuration/models/) lists for the model, and accept any other.

Without `options.effort`, usine sends no effort, and the harness uses its own default for the model. That default can change with the harness version or the model. A new agent has no effort. usine doesn't add one to a stored agent, or remove the one it has.

usine gives one value a meaning: `off` turns thinking off for Claude Code.

If the harness refuses `options.effort`, the attempt fails with the harness's own message. If it refuses `decision.options.effort`, the coordinator logs the message and completes the attempt with the child's report. A harness can also ignore a value that it doesn't know and use another level without an error.

## Coordinator

Every attempt runs on the event-driven coordinator with no parent session or extra model credential. It starts a child session with the rendered prompt, forwards operator messages to the active child, and converts the child's report into the attempt outcome. The [child-session budget](/reference/configuration/settings/#instance-settings) (`settings.max_children`) caps total child sessions per attempt.

If you configure `decision`, the coordinator invokes a single completion on the agent's harness and worker credential whenever a child report has no reserved or outcome marker, deciding whether to complete the attempt, start a follow-up child within budget, report a question/blocker/failure, or retry. Decision completions count toward attempt token usage and time out after 10 minutes. If a completion fails or times out, the coordinator logs the reason and completes the attempt with the report.

```yaml
---
harness: codex
model: gpt-6-astra
options:
  effort: medium
decision:
  model: gpt-6-astra
  options:
    effort: low
---
Complete one repository task at a time.
```

If an active child cannot resume after an orchestrator restart (or loses its worker/checkout), the coordinator starts one replacement child within the child-session budget; exhausting the budget fails the attempt with a retryable `InfraFailure`. For upgrading in-flight attempts from older versions with a Pi parent session, see [Upgrade from a version with a Pi parent session](/guides/upgrade-an-instance/#upgrade-from-a-version-with-a-pi-parent-session).

## Harness requirements

| Harness | Version requirement | Authentication | Workers |
| --- | --- | --- | --- |
| `antigravity` | Antigravity CLI `1.6.5` or later (`agy`), Node.js on remote hosts | Antigravity Google login (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`) or `GEMINI_API_KEY` (attempt or gateway) | Local, SSH, Cloudflare |
| `claude` | Claude Code with `auth status --json` | Claude subscription login, setup token, or API key | Local, SSH, Cloudflare |
| `codex` | Codex CLI `0.164.0` or later where you install it; `0.177.1` in the attempt image and the Cloudflare sandbox image (`0.164.0` also accepted) | ChatGPT login or API key | Local, SSH, Cloudflare |
| `opencode` | OpenCode `2.3.2` (`@opencode/cli`), Node.js | OpenAI API key (attempt or gateway), or OpenCode Go or Google key (gateway) | SSH |
| `pi` | Bundled Pi runtime | Provider API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`) or `openai-codex` ChatGPT login | Local |

For workers using host subscription logins, authenticate as the worker user:

```sh
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser
claude auth login
codex login --device-auth
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --status
claude auth status
codex login status
```

Local Codex launches use file credential storage (`~/.codex/auth.json` or `$CODEX_HOME/auth.json`) so `usine login` and `usine logout` manage them cleanly. For Pi with a ChatGPT subscription, use `/login` → **Sign in with an account** → **OpenAI Codex** (`openai-codex/...` models); other Pi account logins are not supported. For Google models in Pi, pass `google/<model>` (such as `google/gemini-4-neon`) with `GEMINI_API_KEY` or your `~/.pi/agent` configuration on a local worker.

- **Billing pools**: Every session records its billing pool at launch (`claudePlan`, `chatgptPlan`, `antigravityPlan`, or `apiKeys`). Claude Code subscription sessions report 5-hour and 7-day plan windows (triggering **Needs attention** warnings at 80%); Antigravity and Pi do not report plan rate windows.
- **Session persistence and recovery**: On Linux SSH workers, Antigravity, Claude Code, and Codex run under a per-child process owner (requiring `/proc` and Node.js) with a two-minute heartbeat lease, so transient SSH disconnects reconnect without losing the turn. Across orchestrator restarts or process exits, Antigravity, Claude Code, Codex, and Pi resume saved conversations and replay unread operator guidance. A child that loses its process gets up to three continuation turns within ten minutes; restarts of the server don't count. Resumed sessions keep cumulative token totals, operator holds, and pauses.
- **Codex models**: Before a Codex child starts, usine checks its model against the models that Codex lists. With a ChatGPT login through the gateway, Codex lists the login's catalog, which includes models newer than the CLI release, such as `gpt-6.3-astra`. With any other login or key, Codex lists the catalog bundled in the CLI, and a model outside it fails with an unknown-model error that names the CLI version and the offered models. If Codex lists no models at all, for example because the catalog request failed, the child starts without the check and logs a warning.
- **Background work**: Claude Code children report background tasks and wait for them to finish (up to [`settings.max_background_wait_minutes`](/reference/configuration/settings/#background-work)).
- **Attribution**: Children run without approval prompts. Claude Code disables default commit/PR attribution unless repository instructions request it; Codex attribution is controlled by your ChatGPT account settings (API-key runs add no attribution).

### Repository configuration

An agent on Claude Code or Codex loads the configuration in its checkout as the harness does on your computer, if the checkout is trusted. By default, every checkout is trusted except for a pull request from a fork. See [Repository trust](/reference/configuration/settings/#repository-trust).

| Harness | Trusted checkout | Other checkout |
| --- | --- | --- |
| Claude Code | `CLAUDE.md`, or `AGENTS.md` if there is no `CLAUDE.md`. `.claude/rules`, `.claude/skills`, `.claude/commands`, and `.claude/agents`. Hooks, `env`, and permission rules in `.claude/settings.json`. The servers in `.mcp.json`, which start without approval | Nothing |
| Codex | `AGENTS.md`, `.agents/skills`, `.codex/skills`, and `.codex/config.toml` with its MCP servers. Not the hooks in `.codex/hooks.json` | `.agents/skills` and `.codex/skills` |
| OpenCode | `AGENTS.md` | The same |
| Pi | `AGENTS.md`, or `CLAUDE.md` if there is no `AGENTS.md`, at the root and in the folders above the checkout | The same |
| Antigravity | `AGENTS.md`, `GEMINI.md`, and `.agents/skills` | The same |

- **`AGENTS.md` and `CLAUDE.md` in one repository**: Claude Code reads `AGENTS.md` only if neither the repository nor a folder above the checkout has a `CLAUDE.md`. If you have both files, put the line `@AGENTS.md` in `CLAUDE.md`. A sentence that only names the file, such as "See AGENTS.md", doesn't load it.
- **Skills for both harnesses**: Claude Code doesn't read `.agents/skills`, and Codex doesn't read `.claude/skills`. To share a skill, keep it in `.agents/skills` and link to it from `.claude/skills`.
- **Settings of the agent**: The agent's model and effort win over the ones in the repository's configuration.
- **Permission rules**: Claude Code applies the repository's `deny` rules. It refuses a call that matches an `ask` rule, because nobody can answer.
- **Hooks**: Hooks run on the worker with the agent's credentials. If the program of a hook isn't installed there, Claude Code ignores the error and continues. A hook that exits with code 2 blocks the action: the agent sees the hook's message, and the same call fails again. Install the program in the attempt image, or let the hook exit with 0 when it is missing.

`decision` sessions, preflight, and the supervisor always run as in a checkout that isn't trusted.

### Antigravity children

Antigravity runs the `agy` CLI (`1.6.5` or later) over ACP (`agy acp`), with read-only headless completions (`--mode plan`) for `decision` brains, on local workers, SSH workers (including attempt containers), and Cloudflare sandboxes:

- **Models and effort**: Configure Google model IDs advertised by `agy` (such as `gemini-4-neon`). usine maps `options.effort` (`off` as `none`, `minimal` and `low` as `low`, `medium`, `high`, and `xhigh`/`max` as `xhigh`) to ACP `thought_level` and `--effort`.
- **Authentication**: Use a host login (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`, recorded under `antigravityPlan`), an attempt `GEMINI_API_KEY`, or a gateway with `google` in `llm_providers` (connect with `usine login google --api-key`, recorded under `apiKeys`). On `host-login` runs, usine sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_ACP_FORCE_FILE_STORAGE=1`, and `AGY_CLI_DISABLE_AUTO_UPDATE=true`, mounts `~/.gemini/antigravity-cli/antigravity-oauth-token` read-write into the containers of Antigravity attempts on SSH workers, starts one host-login session at a time per worker, and checks sign-in status with `agy login --status` during preflight. On remote workers, a new Antigravity session fails to start if usine can't connect to its process on the worker within 60 seconds. A saved session that usine reopens, after a restart or after its process was lost, keeps trying until the worker answers. Each time the worker doesn't answer in time, usine gives it twice as long on the next try. While usine connects to a reopened host-login session, new Antigravity host-login sessions and login checks on that worker wait. When running host logins behind a gateway without a `google` slot, add `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, and `accounts.google.com` to the gateway's `egress-allowlist`. On local and SSH workers, API-key and gateway routes set `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and `USINE_ANTIGRAVITY_HOME`, and write `antigravity-cli/settings.json` (`{"modelProvider":"gemini"}`) inside the attempt home so `agy` calls the configured Gemini API endpoint; Cloudflare sandboxes bake `antigravity-cli/settings.json` into the sandbox image and inject `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`.
- **Host-login trust**: The Antigravity token file holds a Google refresh token, also when boxd manages the sign-in, and the attempt's code can read it. Use the host login only for repositories and loops that you trust, and keep untrusted work off the worker. See [What attempts can read](/guides/add-an-ssh-worker/#what-attempts-can-read) for the contents of each harness's file.
- **Session handoff**: Host-login sessions using the default Antigravity home support manual handoff with `agy --resume`.

### OpenCode children

OpenCode runs `opencode serve` behind a per-child bridge on SSH workers (not supported on local workers or Cloudflare sandboxes) and requires `rg` on `PATH` (included in the worker image):

- **OpenAI models** (`gpt-5.4-mini` or `openai/<model>`): call the OpenAI Responses API using the attempt's `OPENAI_API_KEY` or the gateway's `openai-responses` slot.
- **OpenCode Go models** (`opencode-go/<model>`, such as `opencode-go/glm-5.3`): require a gateway with `opencode-go` in `llm_providers` (connect with `usine login opencode-go --api-key`).
- **Google models** (`google/<model>`, such as `google/gemini-4-neon`): require a gateway with `google` in `llm_providers` (connect with `usine login google --api-key`). usine wires the gateway's `google` slot through `USINE_OPENCODE_GOOGLE_BASE_URL`.

A model with any other provider prefix, such as `anthropic/<model>`, is refused when you save the agent, with the list of supported providers.

Each child uses isolated OpenCode data, config, state, and cache directories inside the attempt home while tool commands keep the worker's `XDG_*` environment. OpenCode reads the checkout's root `AGENTS.md`, and the one of a subfolder after the agent reads a file there. Checkout plugins, skills, MCP servers, `CLAUDE.md`, web fetch and search, and interactive questions are off. Usage records under `apiKeys`, and steering, interrupts, background commands, and restart recovery work like other harnesses.

## Preflight

Configuration saves and startup validate each agent's brain against its eligible workers (checking role capabilities, placements, credential routes, model providers, binaries, and versions) without installing harnesses. When an agent omits `workers` and no loop restricts it, every configured worker is eligible; when an agent or its loops set `workers`, only those eligible workers admit and preflight the agent. See [Run worker preflight](/guides/run-worker-preflight/).

### Model warnings

Preflight also reads the models that Antigravity, Claude Code, Codex, and OpenCode offer on each worker, with the credential that an attempt would use. If no eligible worker offers an agent's `model`, the web and desktop apps mark the agent in **Instance > Agents**, and the agent's page shows the reason:

> No connected worker offers claude-opus-5-6. Checked: local, eu-1.

The warning names the workers that listed the harness's models. An agent's `decision` model gets the same warning. Preflight reads the models of its provider too, but never refuses a save because of the `decision` model.

- You can save an agent that has a warning. The warning clears on the next read after a worker lists the model, for example when you update the harness on a worker and [run its preflight](/guides/run-worker-preflight/).
- Aliases count: a model matches if the harness lists it by name or as the model that an alias such as `opus` stands for.
- A paused worker's list doesn't count.
- An agent has no warning when no worker lists the models of its harness and model provider. Pi lists none. If Antigravity, Claude Code, or Codex can't list its models, preflight still passes, and the server logs the reason at Info. If OpenAI refuses Codex's credential or Google refuses Antigravity's credential, preflight fails that harness's login check. OpenCode's own checks need its list, so its preflight fails without one.
- A model that OpenCode turned off on the worker doesn't count as offered, and preflight refuses an agent whose `model` is turned off.
- Only instance admins see the warning, because it names workers.

Every GitHub comment, issue, pull request, and review authored by an agent ends with `— usine agent: <name>`.

## Step outputs

An agent can return up to 10 structured JSON documents per attempt by writing `.usine/outputs/<slug>.json` (lowercase letters, digits, hyphens, or underscores; each file and its JSON content at most 8 MiB):

```json
{
  "type": "balade.walkthrough",
  "content": {
    "title": "Change walkthrough",
    "sections": []
  }
}
```

`type` is a non-empty string (≤ 128 UTF-16 code units), `content` is any JSON value, and an optional `commit` must match the attempt's pinned base commit (provided in child completion instructions). `.usine/` is excluded from commits and salvage. The orchestrator collects outputs on local, SSH, and Cloudflare workers (requiring Node.js on `PATH`), redacts attempt credentials before computing byte size and SHA-256, and stores references in the step result. The task page and operator API list and serve stored outputs; see [Step outputs](/reference/operator-api/#step-outputs).

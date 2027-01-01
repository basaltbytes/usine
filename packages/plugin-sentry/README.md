# @usine/plugin-sentry

The `sentry` plugin for [usine](https://github.com/basaltbytes/usine). Install it separately from `@usine/server` to observe Sentry issues on the `sentry.issue` stream and give agents server-authenticated tools to inspect, archive, and resolve issues.

## Configuration

1. In Sentry, create an Internal Integration under **Settings > Developer Settings**. Under **Permissions**, set **Issue & Event** to **Read**. Choose **Read & Write** if your agents use `sentry.archive` or `sentry.resolve`. Leave the webhook off: usine reads Sentry every few minutes without it.
2. Copy the integration's token into the instance's `.env`:

   ```sh
   SENTRY_AUTH_TOKEN=<token>
   ```

3. In the instance folder, install the plugin:

   ```sh
   usine plugin add @usine/plugin-sentry
   ```

4. Fill in the entry that opens in your editor, then save it. Only `token`, `organization`, and `projects` are required. Set `token` to `SENTRY_AUTH_TOKEN`, the name of the variable.
5. Run `usine restart`.

An entry with every setting:

```yaml
plugins:
  sentry:
    package: "@usine/plugin-sentry"
    secrets:
      token: SENTRY_AUTH_TOKEN
      client_secret: SENTRY_CLIENT_SECRET
    organization: acme
    projects: [api, web]
    poll_minutes: 5
    base_url: https://sentry.io
```

### Settings and secrets

- **Plugin name**: `sentry`
- **`organization`** (required): Sentry organization slug.
- **`projects`** (required): non-empty list of Sentry project slugs to poll and expose to tools.
- **`poll_minutes`** (integer >= 1, default `5`): minutes between Sentry polls.
- **`base_url`** (URL, default `https://sentry.io`): Sentry server URL; set this for self-hosted Sentry.
- **`secrets.token`** (required): environment variable with a Sentry auth token (`event:read`, which is **Read** on **Issue & Event**, plus `event:write` for `sentry.archive` and `sentry.resolve`).
- **`secrets.client_secret`** (optional): environment variable with the Client Secret of a Sentry Internal Integration delivering issue webhooks to `POST /webhooks/sentry`. Omit it for polling alone (the webhook route returns 503).

## Try it on one issue

For a first run, limit the loop to one unresolved issue with its short ID. With `backfill: true`, the loop also takes an issue that exists already:

```markdown
---
trigger:
  on: sentry.issue
  if: 'item.shortId == "API-1A2"'
  backfill: true
repository: acme/api
agent: triager
tools:
  - sentry.get_issue
  - sentry.get_event
---

Read the latest event for {{ item.shortId }} with sentry.get_event.
Find the cause in the repository, and explain it in the report.
```

When the run does what you expect, widen the condition as in the next example.

## Triggers, tools, and operations

- **Trigger (`sentry.issue`)**: polls unresolved issues across the configured projects and starts a new episode on transitions to `regressed` or `escalating`. Loops require `if` and `repository`; set `backfill: true` to evaluate existing unresolved issues once.
- **Read tools**: `sentry.get_issue`, `sentry.list_events`, and `sentry.get_event` (accepts optional `id` and `eventId`).
- **Acting tools**: `sentry.archive` (accepts `until: "escalating"` by default, or `"forever"`) and `sentry.resolve`. All tools default to the run's issue and accept `with: { projects: [...] }` bounds per loop.
- **Operation (`sentry.recheck`)**: admin-only instance operation that checks Sentry access and triggers an immediate poll.

```markdown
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
Check {{ item.url }} against the repository, open an issue for a defect, or archive noise.
```

## Documentation

- [Install a plugin](https://docs.usine.dev/guides/install-a-plugin/)
- [Plugins reference](https://docs.usine.dev/reference/configuration/plugins/)

## Contributing

From the [usine monorepo](https://github.com/basaltbytes/usine), run checks and tests with Turborepo:

```sh
pnpm exec turbo run check --filter=@usine/plugin-sentry
pnpm exec turbo run test --filter=@usine/plugin-sentry
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and report issues in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

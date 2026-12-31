# @usine/plugin-sentry

The `sentry` plugin for [usine](https://github.com/basaltbytes/usine). Install it separately from `@usine/server` to observe Sentry issues on the `sentry.issue` stream and give agents server-authenticated tools to inspect, archive, and resolve issues.

## Configuration

Install the package in your instance directory with an exact version:

```sh
npm install --save-exact @usine/plugin-sentry
```

Declare the plugin under `plugins.sentry` in `usine.yaml`, set the mapped environment variables in your instance environment or `.env` file, and restart usine.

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
- **`secrets.token`** (required): environment variable with a Sentry auth token (`event:read`, plus `event:write` for `sentry.archive` and `sentry.resolve`).
- **`secrets.client_secret`** (optional): environment variable with the Client Secret of a Sentry Internal Integration delivering issue webhooks to `POST /webhooks/sentry`. Omit it for polling alone (the webhook route returns 503).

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

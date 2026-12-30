# @usine/plugin-github

The `github` plugin for [usine](https://github.com/basaltbytes/usine). It is bundled with `@usine/server` and provides the `github.issue` and `github.pr` trigger streams along with the `github.labels` loop effect, using the instance's GitHub identity.

## Configuration

Because `@usine/server` bundles this plugin, it runs with default settings even without an entry in `usine.yaml`. Do not set `package` under `plugins.github`.

```yaml
plugins:
  github:
    poll_interval: 60
    webhooks:
      mode: endpoint
      public_url: https://usine.example.com/webhooks/github
    secrets:
      webhook_secret: USINE_GITHUB_WEBHOOK_SECRET
```

### Settings and secrets

- **Plugin name**: `github`
- **`poll_interval`** (integer >= 1, default `60`): seconds between poll cycle starts (extended during rate-limit backoff).
- **`webhooks.mode`** (`off`, `deliveries`, or `endpoint`, default `off`): source of early-poll webhook hints. Both `deliveries` and `endpoint` require a GitHub App identity; polling continues in all modes.
- **`webhooks.public_url`** (URL, required when `webhooks.mode` is `endpoint`): public HTTPS URL that GitHub delivers to, ending in `/webhooks/github`.
- **`secrets.webhook_secret`** (optional; required when `webhooks.mode` is `endpoint`): environment variable containing the GitHub App's webhook secret, used to verify `POST /webhooks/github` deliveries via `x-hub-signature-256` (HMAC-SHA256).

## Triggers and effects

### Triggers

- **`github.issue`**: observes issues in registered repositories. Supports `labels` and `ci` loop keys, `backfill` (default `true`), and CEL `if` expressions over `item`.
- **`github.pr`**: observes pull requests in registered repositories. Supports `labels`, `ci`, and `check` loop keys, `backfill` (default `true`), and CEL `if` expressions over `item`.

### Effects

- **`github.labels`**: adds or removes labels on a GitHub issue or pull request. Accepts `add` (list of labels), `remove` (list of labels), and an optional `target`: `item` by default, `pull_request` at `ci_green` for `github.issue` loops, or `opened_issue` at an outcome for loops on any stream, which adds labels to the issues that the run opened, needs at least one label in `add`, and doesn't accept `remove`. Changes are idempotent and revertible.

```markdown
---
trigger:
  on: github.issue
  label: [ready-for-agent]
  if: 'item.state == "OPEN"'
agent: builder
effects:
  - use: github.labels
    on: [start]
    with:
      add: [in-progress]
      remove: [ready-for-agent]
---

Investigate issue #{{ item.number }} and open a pull request with tests.
```

## Documentation

- [Install a plugin](https://docs.usine.dev/guides/install-a-plugin/)
- [Plugins reference](https://docs.usine.dev/reference/configuration/plugins/)

## Contributing

From the [usine monorepo](https://github.com/basaltbytes/usine), run type checks and tests for this package with Turborepo:

```sh
pnpm exec turbo run check --filter=@usine/plugin-github
pnpm exec turbo run test --filter=@usine/plugin-github
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and report issues in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

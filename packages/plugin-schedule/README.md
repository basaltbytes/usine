# @usine/plugin-schedule

The `schedule` plugin for [usine](https://github.com/basaltbytes/usine). It is bundled with `@usine/server` and provides the `schedule` trigger stream, opening one run per selected repository at each matching cron time.

## Configuration

- **Plugin name**: `schedule`
- **Settings**: none
- **Secrets**: none

Because `@usine/server` bundles this plugin and it defines no plugin-level settings, no `plugins.schedule` entry is needed in `usine.yaml`.

## Triggers

- **`schedule`**: emits one tick per selected repository on a five-field cron schedule. Loops on this stream require an `if` expression and support the `ci` loop key (`backfill` is disabled). After server downtime, only the latest missed tick fires.

### Trigger settings

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `cron` | Yes | None | Five-field cron expression, such as `0 9 * * 1-5` |
| `tz` | No | `UTC` | IANA time zone for evaluating `cron` |

Each tick provides `item.tick` in CEL expressions and prompt templates with `scheduledAt` (UTC ISO timestamp), `scheduledAtLocal`, `cron`, and `tz`.

```markdown
---
trigger:
  on: schedule
  cron: "0 9 * * 1-5"
  tz: Europe/Paris
  if: "true"
agent: maintainer
---

Run the scheduled maintenance check for {{ item.tick.scheduledAtLocal }}.
```

## Documentation

- [Install a plugin](https://docs.usine.dev/guides/install-a-plugin/)
- [Plugins reference](https://docs.usine.dev/reference/configuration/plugins/)

## Contributing

From the [usine monorepo](https://github.com/basaltbytes/usine), run type checks and tests for this package with Turborepo:

```sh
pnpm exec turbo run check --filter=@usine/plugin-schedule
pnpm exec turbo run test --filter=@usine/plugin-schedule
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and report issues in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)

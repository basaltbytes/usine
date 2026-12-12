# @usine/plugin-schedule

The `schedule` plugin of [usine](https://github.com/basaltbytes/usine). It declares the `schedule` stream, whose loops open one run for each selected repository at each time of a cron expression. The usine server bundles it and loads it through its plugin registry, like any other plugin.

0.x APIs change without notice. The package depends on `@usine/plugin` and `@usine/core`, and on no other `@usine` package. It uses no optional host service. Supply the peer dependency `effect` at the pinned version.

## Exports

| Export             | What it is                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| default            | The plugin, `schedulePlugin`                                                                       |
| `schedulePlugin`   | The `schedule` plugin: its manifest and its layer                                                  |
| `scheduleStream`   | The `schedule` stream's descriptor, with its settings fields and the CEL environment of `item.tick` |
| `scheduleStreams`  | The plugin's streams                                                                               |
| `ScheduleSettings` | The settings of a loop's trigger: `cron`, a five-field cron expression, and `tz`, `UTC` by default |

## The schedule stream

A loop on `schedule` sets `cron` and `tz` in its trigger's settings, and requires `if:`. At each cron time, the source hands the core one tick for each repository that the loop selects. Its payload is `item.tick = { scheduledAt, scheduledAtLocal, cron, tz }`: `scheduledAt` is the UTC time of the tick, and `scheduledAtLocal` is the same instant in `tz`. The core evaluates `if:`, renders the prompt, applies the approval policy, and opens the run.

A tick's fingerprint is the canonical repository name and `scheduledAt`, and its item is `["schedule", <repository>]`, so the dedup key of a run is `[loop, repository, scheduledAt]`. A local time that a DST change skips fires at the instant after the gap, and one that a DST change repeats fires at both of its instants.

The source evaluates its subscriptions at startup, then sleeps until the next cron time, at most one minute, or until `SourceContext.changed` completes because the configuration is loaded again. It remembers the ticks it handed in memory, for each loop's trigger: after a restart, or when a loop's trigger changes, only the latest missed tick fires, and the core's dedup ledger keeps a tick from opening a second run.

## Failures

The source replaces its failures after each cycle, through `PluginFailures`:

| Code                   | When                                                                            |
| ---------------------- | ------------------------------------------------------------------------------- |
| `schedule.cron_failed` | A cron expression has no time to compute, such as `0 0 30 2 *` (February 30)    |
| `schedule.tick_failed` | The core couldn't take a repository's tick; the next cycle hands it again       |

The core reports a loop that couldn't evaluate a tick, such as a prompt that didn't render, as its own failure of the plugin.

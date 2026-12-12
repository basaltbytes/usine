# @usine/plugin-schedule

## 0.1.0

### Minor Changes

- c095ea5: The `schedule` plugin moves to its own package, `@usine/plugin-schedule`, which depends on `@usine/plugin` and `@usine/core` only and uses only the plugin contract. Its root entry exports the plugin as default, with its stream descriptor and settings schema. `SourceContext` in `@usine/plugin/source` gains `changed`, which completes when the configuration is loaded again, so that a source that waits between reads reads its subscriptions again at once. The orchestrator registers the plugin in its composition root, and the overview prunes dismissed entries once every running source has reported its failures. The `schedule.agent_missing` failure is gone, because a loop whose agent isn't in the roster is quarantined when the configuration loads. `@usine/api/needs` no longer exports `ScheduleAgentFailure`, `ScheduleCronFailure`, `ScheduleTickFailure`, or `ScheduleFailure`.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.

### Patch Changes

- Updated dependencies [ef995b1]
- Updated dependencies [905f42e]
- Updated dependencies [5cf410b]
- Updated dependencies [c095ea5]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [b26993c]
- Updated dependencies [c095ea5]
- Updated dependencies [249ba15]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [586f618]
- Updated dependencies [c095ea5]
- Updated dependencies [7555b53]
- Updated dependencies [b26993c]
  - @usine/core@0.11.0
  - @usine/plugin@0.1.0

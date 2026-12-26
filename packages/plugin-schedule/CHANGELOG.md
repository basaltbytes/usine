# @usine/plugin-schedule

## 0.1.0

### Minor Changes

- c095ea5: The `schedule` plugin moves to its own package, `@usine/plugin-schedule`, which depends on `@usine/plugin` and `@usine/core` only and uses only the plugin contract. Its root entry exports the plugin as default, with its stream descriptor and settings schema. `SourceContext` in `@usine/plugin/source` gains `changed`, which completes when the configuration is loaded again, so that a source that waits between reads reads its subscriptions again at once. The orchestrator registers the plugin in its composition root, and the overview prunes dismissed entries once every running source has reported its failures. The `schedule.agent_missing` failure is gone, because a loop whose agent isn't in the roster is quarantined when the configuration loads. `@usine/api/needs` no longer exports `ScheduleAgentFailure`, `ScheduleCronFailure`, `ScheduleTickFailure`, or `ScheduleFailure`.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.

### Patch Changes

- 58faf80: The bundled plugins declare `@usine/plugin` as a peer dependency so they use the server's copy of the plugin contract.
- Updated dependencies [3b170af]
- Updated dependencies [ef995b1]
- Updated dependencies [905f42e]
- Updated dependencies [5cf410b]
- Updated dependencies [473b47b]
- Updated dependencies [c095ea5]
- Updated dependencies [1bc3ee2]
- Updated dependencies [67b375c]
- Updated dependencies [2102e22]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [c095ea5]
- Updated dependencies [5c4e320]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [586f618]
- Updated dependencies [c095ea5]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [3f9b7bd]
- Updated dependencies [5658c02]
- Updated dependencies [db87691]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [7555b53]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
  - @usine/core@0.11.0
  - @usine/plugin@0.1.0

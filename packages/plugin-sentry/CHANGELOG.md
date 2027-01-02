# @usine/plugin-sentry

## 0.1.0

### Minor Changes

- 58faf80: Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.

### Patch Changes

- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- b8d63b9: A loop on any stream can label the GitHub issues that its run opened: set `target: opened_issue` in a `github.labels` effect at an outcome. If the run ends with that outcome and reported no issue, it fails and **Needs attention** shows why.
- 234052d: The plugin's page shows the defaults of `poll_minutes` and `base_url`. The README names the token variable `SENTRY_TOKEN`, as the entry that `usine plugin add` opens does.
- Updated dependencies [5cf410b]
- Updated dependencies [473b47b]
- Updated dependencies [c095ea5]
- Updated dependencies [b411dc8]
- Updated dependencies [b26993c]
- Updated dependencies [e474c90]
- Updated dependencies [c095ea5]
- Updated dependencies [b8d63b9]
- Updated dependencies [249ba15]
- Updated dependencies [1736da4]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [586f618]
- Updated dependencies [c6903b9]
- Updated dependencies [c095ea5]
- Updated dependencies [861d35a]
- Updated dependencies [a9d333a]
- Updated dependencies [58faf80]
- Updated dependencies [7555b53]
  - @usine/plugin@0.1.0

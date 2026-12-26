# @usine/plugin-webhook

## 0.1.0

### Minor Changes

- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.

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

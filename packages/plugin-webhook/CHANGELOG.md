# @usine/plugin-webhook

## 0.1.0

### Minor Changes

- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.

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

---
"@usine/core": minor
"@usine/plugin": patch
---

`@usine/core/message` adds `renderFromCatalog`, which builds the sentence and the title of a code's entry in a catalog from its data, and `renderTitledFromCatalog`, which also requires the entry's title; both fail with `MessageRenderError`. `checkFailureReport` in `@usine/plugin/host` now returns the title and the sentence that it rendered, and its error names the failure's key and why it didn't render.

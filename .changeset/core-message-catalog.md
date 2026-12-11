---
"@usine/core": minor
"@usine/plugin": minor
---

`@usine/core/message` no longer has `coreNamespaces`, since the core's catalog is in `@usine/api/messages`, which computes it with the new `messageNamespaces(entries)`; `@usine/plugin/message` no longer re-exports it. `checkEntry` refuses `number`, `time` and `selectordinal` arguments beside `date`, and accepts an entry whose data has no field. `renderMessage` escapes the Markdown of a string argument only where the sentence shows it, so a `select` on a value with an underscore matches. `renderMessageResult` renders without an effect, and `plainText` removes a sentence's Markdown escapes. `@usine/core/merge` no longer has `mergeRefusalMessage` and `mergeRefusalReason`; they are in `@usine/api/messages`.

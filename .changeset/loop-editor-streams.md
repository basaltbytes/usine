---
"@usine/server": minor
---

The loop editor reads the streams from `GET /api/configuration/capabilities`, which now lists each registered stream with its label, settings, flags, and CEL environment. The stream list, a stream's setting fields and their defaults, the label fields, the check run field, the payload fields that CEL completion offers, and the Flow view's split between item loops and schedule loops all come from there, so a stream that the server registers appears in the editor. Streams show by their labels, such as **Issue** and **Pull request**. The loop views in the operator API carry a trigger's `settings` in place of `cron` and `timeZone`, and its `backfill` when the loop sets one.

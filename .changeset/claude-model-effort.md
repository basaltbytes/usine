---
"@usine/agents": patch
---

The Claude harness returns `UnsupportedEffortError` before sending the first message when Claude Code reports that the model doesn't support the requested effort. For example, Claude Opus 5.6 rejects `effort: off`. The error includes the efforts that Claude Code lists for the model.

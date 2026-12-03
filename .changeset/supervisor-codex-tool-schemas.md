---
"@usine/server": patch
---

A supervisor that runs on Codex answers its turns. Each turn used to stop before Codex started, because the input schema of every operator tool without a required parameter, such as `overview` and `workers`, had a `required` key without a value, which isn't JSON, so usine couldn't pass the tools to Codex. These input schemas now leave `required` out.

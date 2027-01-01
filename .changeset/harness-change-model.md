---
"@usine/core": minor
"@usine/server": patch
---

When you change the harness of an agent or the supervisor in the web or desktop app, the model changes to the first one that the catalog lists for the new harness, or becomes empty if there is none; a model that the catalog doesn't list for the previous harness stays. `@usine/core/agent/model-catalog` exports this rule as `withHarness`.

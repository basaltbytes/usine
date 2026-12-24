---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The web and desktop apps warn when no connected worker offers an agent's model. A mark follows the model in the agents list, and the agent's page shows the sentence, such as "No connected worker offers claude-opus-5-6. Checked: local, eu-1." In the configuration views, an agent's `modelWarnings` has a `usine.agent_model_not_offered` message for its model and one for its `decision` model. The server compares each model with the lists that unpaused workers returned in their last preflight. Each worker preflight also reads the models of the provider that a `decision` model uses, and a failure to read them doesn't refuse a save. The warning never prevents a save, and it clears on the next read after a worker lists the model. Only instance admins get it, because it names workers.

---
title: Model catalog
description: The models and efforts that the web and desktop apps suggest for each harness.
---

The model catalog lists the models of each harness and the options of each model, such as its reasoning efforts. The web and desktop apps read it to suggest a model and an effort for an agent, the supervisor, and a conversation on your computer.

The catalog only suggests. usine checks no value against it: an agent can have any model and [effort](/reference/configuration/agents/#reasoning-effort), and usine passes both to the harness as written. The apps show a stored value that the catalog doesn't list as it is. The API returns the labels of the catalog with each [brain](/reference/operator-api/#brains).

## Where the catalog is

The catalog is part of the usine version that you run, so a usine upgrade updates it. You can't change it in the instance's configuration.

- A running instance returns it from `GET /api/configuration/models` (permission `read`).
- In the repository, it is [`packages/core/src/agent/model-catalog.json`](https://github.com/basaltbytes/usine/blob/main/packages/core/src/agent/model-catalog.json).
- In TypeScript, `@usine/core/agent/model-catalog` exports it as `modelCatalog`, with its schema, `ModelCatalog`.

## Shape

The catalog has one entry for each harness ID. This example has one model and leaves out some of its choices:

```json
{
  "codex": {
    "options": [
      {
        "id": "effort",
        "label": "Effort",
        "kind": "select",
        "role": "reasoning",
        "choices": [
          { "id": "low", "label": "Low" },
          { "id": "high", "label": "High" }
        ]
      }
    ],
    "models": [
      {
        "id": "gpt-6.3-astra",
        "label": "GPT-6.3-Astra",
        "options": [
          {
            "id": "effort",
            "label": "Effort",
            "kind": "select",
            "role": "reasoning",
            "choices": [
              {
                "id": "low",
                "label": "Low",
                "description": "Fast responses with lighter reasoning",
                "default": true
              },
              { "id": "xhigh", "label": "Extra high" }
            ]
          }
        ]
      }
    ]
  }
}
```

### Harness

| Field | Description |
| --- | --- |
| `options` | The options of a model that `models` doesn't list. |
| `models` | The models to suggest, each with its `id`, `label`, and `options`. It's empty for Antigravity, OpenCode, and Pi. |

### Option

| Field | Description |
| --- | --- |
| `id` | The name of the option, unique in its model. The option with the ID `effort` has the values to suggest for an agent's `options.effort`. |
| `label` | The name to show. |
| `kind` | `select` for an option with suggested values, or `boolean` for one that is on or off. |
| `role` | `reasoning` for an option that sets how much the model reasons. Other options don't have the field. |
| `choices` | The values to suggest for a `select` option, at least one. |

### Choice

| Field | Description |
| --- | --- |
| `id` | The value that the harness gets. |
| `label` | The name to show. |
| `description` | Optional. What the value is for. |
| `default` | Optional. `true` for the value that the harness uses when it gets none. An option has at most one. |

## How the apps use it

- The model field suggests the models of the harness, and accepts any other model ID.
- If you change the harness of an agent or the supervisor, and the model field is empty or has a model that the catalog lists for the previous harness, the field gets the first model of the new harness. It becomes empty if the catalog lists no models for the new harness. A model that the catalog doesn't list for the previous harness stays. You can't change the harness while the app loads the catalog.
- The first choice of the effort control is **Default**, which sets no effort, so the harness uses its own. If the catalog marks that effort, the choice names it, such as **Default (Low)**. The other choices are those of the model, with their descriptions, or those of the harness for a model that the catalog doesn't list. You can enter any other effort.
- A new agent has no effort until you set one. A change of the model or the harness keeps the effort as it is, set or not.
- In a conversation on your computer, the model control lists the models that the computer's agent reports, then the other ones of the catalog, and accepts any other model ID. If you choose another agent, the conversation gets a model that this agent reports.

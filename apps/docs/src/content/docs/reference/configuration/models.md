---
title: Model catalog
description: The models and efforts that the web and desktop apps suggest for each harness.
---

The model catalog lists the models of each harness and the options of each model, such as its reasoning efforts. The web and desktop apps read it to suggest a model and an effort for an agent, the supervisor, and a conversation on your computer.

The catalog only suggests. usine checks no value against it: an agent can have any model and [effort](/reference/configuration/agents/#reasoning-effort), and usine passes both to the harness as written. The apps show a stored value that the catalog doesn't list as it is.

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
| `models` | The models to suggest, each with its `id`, `label`, and `options`. It's empty for a harness whose models depend on your providers, such as Pi and OpenCode. |

### Option

| Field | Description |
| --- | --- |
| `id` | The name of the option, unique in its model. The option with the ID `effort` has the values to suggest for an agent's `effort`. |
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
- The effort control lists the choices of the model with their descriptions, and marks the default one with **Default**. For a model that the catalog doesn't list, it has the choices of the harness. You can enter any other effort.
- A new agent has the default effort of its model, or `medium` if the catalog doesn't name one. The effort follows the model until you set it. After that, a change of the model keeps your effort.
- In a conversation on your computer, the models come from the list of that computer's agent, and the efforts from the catalog.

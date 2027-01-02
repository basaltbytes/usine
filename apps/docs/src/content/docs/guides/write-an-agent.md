---
title: Write an agent
description: Choose a harness, model, reasoning effort, and standing instructions.
---

Create an instance-level agent that loops can reference for repository work.

## Prerequisites

- Instance admin access
- Full web pages enabled (`settings.web_pages: all`; **Instance > Agents** is hidden in essential mode, though `usine config edit` works in either mode)
- Workers with the chosen child harness and credentials configured (see [Harness requirements](/reference/configuration/agents/#harness-requirements))

## Procedure

1. Open **Instance > Agents**, select **New agent**, enter a kebab-case name such as `developer`, and select **Continue**.
2. Choose a harness and a model ID (for example, **Codex** and `gpt-6-astra`). Pi model IDs use the `provider/model` format. To set the reasoning effort, choose one under **Effort**: with **Default**, the harness uses its own. The form suggests the models of the harness and the efforts of the model, and accepts any other value that the harness supports. See [Model catalog](/reference/configuration/models/).
3. Enter standing instructions in the persona field:

   ```text
   Complete one repository task at a time. Follow the repository instructions.
   Run the required checks, keep the branch reviewable, and push before finishing.
   Record blockers on the issue or pull request. Do not merge.
   ```

   The agent also loads the repository's own instructions and skills, so the persona doesn't need to repeat them. See [Repository configuration](/reference/configuration/agents/#repository-configuration).

4. Select **Save** and resolve any validation or preflight errors before assigning the agent to a loop. A [model warning](/reference/configuration/agents/#model-warnings) doesn't prevent the save.

## Check the result

Confirm that the agent appears in **Instance > Agents** and in the loop form's **Agent** selector. New runs use the saved definition; for failed runs created before an edit, select **Retry with current agent** or **Edit and retry**.

You can also edit an existing agent from the CLI with `EDITOR=vi usine config edit agent developer`. See [Agents](/reference/configuration/agents/) for coordinator and preflight details.

## Compare models

The **Models** section on an agent page compares the harness and model combinations that the agent used across merged tasks over 7 days, 30 days, or all stored runs. Each task counts under the harness and model of the agent's first attempt (regardless of reasoning effort). The table shows merged tasks, first-review pass rate, median review rounds, and median tokens, cost, and time to merge, marking the active model as **Configured**. Once at least two models have five or more merged tasks, the summary highlights which model passed first review most often.

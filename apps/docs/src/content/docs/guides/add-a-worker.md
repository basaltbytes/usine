---
title: Add a local worker
description: Run child sessions on the orchestrator machine.
---

Add local capacity for attempts that run on the orchestrator host under the orchestrator's Unix account.

## Prerequisites

- Instance admin access
- Git and your rostered coding-agent harnesses on the orchestrator user's `PATH`, with credentials configured
- Trust in the repositories and agents running locally, because local child sessions share the orchestrator user's filesystem and credentials

## Procedure

1. Verify that the host has enough memory for all concurrent attempts. Preflight requires at least 1.5 GiB per slot and warns below 3 GiB; repository builds may need more.
2. Open **Instance > Workers**, select **New worker**, and enter a kebab-case name such as `local-two`.
3. Select kind `local`, set **Concurrent attempts** to the slot count the host can support, and save.
4. If preflight reports an error, fix the missing tool or credential and save again.

## Check the result

Confirm that the worker appears in **Overview** and **Instance > Workers** with passing preflight and the configured slot count.

Local child checkouts are stored under `.usine/workers/<name>/attempts/`. To isolate attempts on another machine, [add an SSH worker](/guides/add-an-ssh-worker/). See [Workers](/reference/configuration/workers/) for all configuration fields.

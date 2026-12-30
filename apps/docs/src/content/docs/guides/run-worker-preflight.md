---
title: Run worker preflight
description: Check worker tools, credentials, and capacity after a repair.
---

Recheck a worker's tools, credentials, and container runtime after fixing a host issue or login.

## Prerequisites

- Instance admin access
- A worker with no active attempt or in-progress preflight

## Procedure

1. Open **Instance > Workers** and select the worker.
2. Review the latest check results and resolve any failing capability on the host or in its worker configuration.
3. Select **Run preflight** and confirm the updated check results.

## Check the result

A passing preflight clears scheduling blocks and updates the last-checked timestamp. A failing check blocks new attempts on that worker and appears in **Needs attention** while other workers continue accepting work. Non-blocking gaps (such as missing kernel journal access for OOM diagnostics) appear under **Preflight findings**.

## Checks at startup

When usine starts, it checks every worker in the background, for up to 60 seconds each. The attempts on a worker resume as soon as that worker's check passes. The server also starts when no worker passes its check.

A worker whose check fails or doesn't answer in time takes no attempts. `usine up` prints the reason, such as `Worker build is unavailable: The check didn't answer within 60 seconds.`, and **Needs attention** shows it. usine checks the worker again after 1, 2, 5, and 10 minutes, then every 10 minutes, and the worker takes attempts once a check passes. To check it sooner, select **Run preflight**. If a check stops on an unexpected error, usine doesn't repeat it, and the orchestrator log has the cause. After you fix it, select **Run preflight**. If the worker still has active attempts, such as attempts that wait to reconnect, restart usine instead: they keep their slots, and the new startup check runs with them in place.

A startup check can end before the worker has pulled a large attempt image. The check one minute later isn't limited to 60 seconds, but each command on the worker still has its usual limit of 10 minutes, so a pull that takes longer fails there too. In that case, pull the image on the worker yourself, then select **Run preflight**.

## What preflight checks

Preflight verifies the harnesses used by saved agents and pulls missing SSH attempt images (saving a worker configuration checks whether the image exists in the registry without blocking to pull it; a follow-up preflight pulls it before admitting work). Preflight never installs harnesses automatically, and provisioned workers run host and harness checks once a machine is created. See [Workers](/reference/configuration/workers/) for all capability checks and limits.

Preflight also reads the models that Antigravity, Claude Code, Codex, and OpenCode offer on the worker. If no worker offers an agent's model, the agent gets a [model warning](/reference/configuration/agents/#model-warnings), and the preflight still passes.

Version-checked harnesses must meet their accepted releases before attempts can launch:

- **Antigravity**: `1.6.5` or later (`agy`).
- **Codex**: `0.164.0` or later on a local worker, or on an SSH worker without a container runtime, where you install the CLI. The attempt image and the Cloudflare sandbox image must have `0.177.1`, the release that usine installs there (`0.164.0` is also accepted). If a configured model is unavailable on the worker's Codex CLI, the launch error lists the offered model IDs and CLI version.
- **OpenCode**: `2.3.2`.

Rebuild worker snapshots or redeploy the Cloudflare Worker when upgrading to a release with updated harness pins.

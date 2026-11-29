---
title: Run worker preflight
description: Check worker tools, credentials, and capacity after a repair.
---

Recheck a running worker after fixing a connection, login, or package.

## Prerequisites

Instance admin access and a worker with no running attempt or other preflight.

## Procedure

1. Open **Configuration > Workers** and select the worker.
2. Read its last check results and fix each failing capability on the worker or in its stored connection.
3. Select **Run preflight** and inspect the updated checks and remediation messages.

## Check the result

A passing preflight restores scheduling and updates the recorded check time. A failed check blocks new attempts on that worker and appears in **Needs attention**. Other workers continue. **Preflight findings** lists gaps that don't block attempts, such as a kernel log that the SSH user can't read, which leaves memory kills without process names. A gateway that is older than the orchestrator doesn't block attempts either; **Needs attention** shows **Gateway upgrade needed** for each worker behind it until a preflight finds it upgraded.

Preflight checks tools and credentials and pulls the SSH attempt image. The preflight of a configuration save doesn't pull: it checks the image that the machine has, or that the registry has it. When the machine lacks the image, the worker takes no attempt until a preflight that starts after the save pulls and checks it. A save that starts while you run preflight waits for it. **Run preflight** checks the harnesses of the saved agents and drops the result of a harness that no saved agent uses. Preflight doesn't install harnesses. Provisioned workers defer machine and harness checks until a machine is available. [Workers](/reference/configuration/workers/) describes the checks and limits.

Codex preflight checks the worker's CLI version against the accepted releases: 0.172.0, which worker images install, 0.164.0, the generated app-server protocol baseline, and 0.159.0 through 0.159.3. Workers built from older images keep passing until you rebuild them. Any other Codex version fails the version check before any account request or agent work. Install a supported version on the worker to restore scheduling.

If Codex does not offer the configured model, the launch error and log include the offered model IDs and the CLI version reported by the app server. Select an offered model or upgrade the worker. Rebuild and select worker snapshots or attempt images to install 0.172.0 on provisioned workers; redeploy the Cloudflare Worker to rebuild its container image.

---
title: Manage workers
description: Add capacity, connect gateways, and check or remove workers.
---

Workers run the child sessions of attempts. Add capacity where your builds should run, connect gateways when isolating credentials, and check worker capabilities with preflight.

## Add capacity

1. [Add a local worker](/guides/add-a-worker/)
2. [Add an SSH worker](/guides/add-an-ssh-worker/)
3. [Add a Boat worker](/guides/add-a-boat-worker/)
4. [Add a boxd worker](/guides/add-a-boxd-worker/)
5. [Add a Hetzner worker](/guides/add-a-provisioned-worker/)
6. [Run attempts in Cloudflare sandboxes](/guides/cloudflare-sandboxes/)

## Connect and maintain workers

1. [Configure a gateway](/guides/configure-a-gateway/)
2. [Connect Boat to a gateway](/guides/connect-boat-to-a-gateway/)
3. [Run worker preflight](/guides/run-worker-preflight/)
4. [Pause a worker](/guides/pause-a-worker/)
5. [Remove a worker](/guides/remove-a-worker/)

The scheduler assigns each new attempt to the first worker (in configured `workers` order) with an available slot. To send work to specific workers, set `workers` on the agent or the loop. See [Worker targeting](/reference/configuration/loops/#worker-targeting).

## Remote child recovery and memory diagnostics

On Linux workers, Claude Code and Codex run under a process owner bundled with usine, so a transient SSH disconnect reconnects to the running child and replays unacknowledged input. Environment values (including gateway caller tokens) pass over stdin rather than command-line arguments, and orchestrator heartbeats renew a two-minute lease so orphaned children terminate automatically.

When an attempt hits a container memory limit (OOM), usine displays the killed processes below the attempt outcome even if the attempt succeeds. To collect kernel OOM details, grant the worker's SSH user read access to the host kernel journal (`sudo usermod -aG systemd-journal <ssh-user>`, then reconnect and re-run preflight). Files in the memory-backed `/dev/shm` count toward the container's `memory_mib` limit. `/tmp` is on the worker's disk, so an attempt can put repository copies and build output there.

---
"@usine/executor": minor
"@usine/server": minor
"@usine/config": patch
"@usine/api": patch
---

Put the `/tmp` of an SSH attempt container on the worker's disk, under the worker's `root`, instead of in memory. Repository copies and build output in `/tmp` no longer use up the container's memory limit or fail at 2,048 MiB, and usine removes the directory with the container. Preflight reports a `container` error if programs can't run from that filesystem because it's mounted with `noexec`, and fails if Docker can't mount an overlay on it. `container.tmpfs_size_mib` now sets the size of `/dev/shm` only, and `container.shm_size_mib` overrides it when both are set.

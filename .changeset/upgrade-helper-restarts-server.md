---
"@usine/server": patch
---

The upgrade helper no longer leaves the server stopped in two cases. When systemd fails to report the state of the stopping server, the helper asks again, and if the stop fails, it starts the previous version again and records that. When the helper is killed before it records a result, the new `ExecStopPost` line of `usine-upgrade.service` starts `usine.service`, and first finishes the database restore of a rollback. If that restore isn't possible, nothing starts and the upgrade record has the manual steps; if the disk is too full for the record, they are in the output of `usine-upgrade.service`. Add that line to an existing unit as described in [Upgrade an instance](https://docs.usine.dev/guides/upgrade-an-instance/#start-the-server-again-after-a-killed-helper).

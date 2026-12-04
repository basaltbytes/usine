---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

A stored loop that the configuration store quarantines can be read and rewritten. `GET /api/configuration/entities/loop/<project>%2F<loop>`, `usine config edit loop`, and the editor in **Configuration > Loops** return its stored text as a loop file, with the failure that quarantines it in the new `quarantine` field of `ConfigurationEntityView`. A write to the loop is a change of the stored loop: the revision records the stored value as `before`, and the loop keeps its paused or running state instead of starting paused like a new loop. `QuarantinedLoop` is a union of `QuarantinedLoopFile`, a loop file that failed to load, and `QuarantinedStoredLoop`, a stored loop with its entity. `quarantinedStoredLoops` returns the stored ones, `storedEntities` returns the loaded entities with the quarantined stored loops, and `formatQuarantinedLoop` in `@usine/config/folder-codec` formats a stored loop without the rules that quarantined it. `usine config import` keeps a quarantined loop that the imported folder doesn't contain and logs that it kept it. **Configuration > Loops** lists a quarantined project loop by its loop name, `project/loop`.

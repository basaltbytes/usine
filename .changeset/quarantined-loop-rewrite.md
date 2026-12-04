---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

A stored loop that the configuration store quarantines can be read and rewritten. `GET /api/configuration/entities/loop/<project>/<loop>`, `usine config edit loop`, and the editor in **Configuration > Loops** return its stored text as a loop file, with the failure that quarantines it in the new `quarantine` field of `ConfigurationEntityView`. A write to the loop is a change of the stored loop: the revision records the stored value as `before`, and the loop keeps its paused or running state instead of starting paused like a new loop. `QuarantinedLoop` has a `stored` field with the stored value, `storedEntities` returns the loaded entities with the quarantined stored loops, and `formatQuarantinedLoop` in `@usine/config/folder-codec` formats a stored loop without the rules that quarantined it. `usine config import` keeps a quarantined loop that the imported folder doesn't contain.

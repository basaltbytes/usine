---
"@usine/server": patch
---

For an instance-local `@usine/server` pin, `usine upgrade`, `usine upgrade --check`, and `usine status` use the instance's `upgrade_channel`. If the pin is newer than the channel release, the check explains why the pin stays unchanged.

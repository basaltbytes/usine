---
"@usine/config": patch
"@usine/server": patch
---

Saving or reverting a loop whose plugin isn't loaded now changes the stored loop, so the change is still there after the plugin loads again. A stored loop that is invalid when usine reads the configuration is now quarantined for you to repair, and the rest of the configuration loads.

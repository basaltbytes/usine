---
"@usine/config": patch
"@usine/server": patch
---

Saving or reverting a loop whose plugin isn't loaded now changes the stored loop, so the change is still there after the plugin loads again. A save refuses such a loop if its fields are invalid or if it names an unknown agent, worker, or repository.

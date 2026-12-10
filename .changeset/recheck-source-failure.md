---
"@usine/server": patch
---

Before a queued run opens, usine reads its item again through the plugin that serves the loop's stream. When the plugin doesn't answer within five seconds, the run opens with its loop's settings, as before, and instance admins see a source failure of the plugin in Needs attention, such as **Plugin github: current failed**, until the plugin answers again.

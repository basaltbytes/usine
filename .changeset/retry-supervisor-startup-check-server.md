---
"@usine/server": patch
---

The supervisor recovers without a restart after a failed startup check, such as when Docker starts slowly after a host reboot. usine checks again every minute and when a message arrives, and the supervisor's status says that it retries.

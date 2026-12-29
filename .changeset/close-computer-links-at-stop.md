---
"@usine/orchestrator": patch
"@usine/server": patch
---

An instance that stops while a member's computer is connected now stores the time it last saw the computer, and no longer logs `Member store operation failed` and `Computer's last connection not stored`. The computer connects again after the restart, without a new sign-in.

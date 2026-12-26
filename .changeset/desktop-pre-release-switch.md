---
"@usine/server": patch
---

The **Desktop updates** window has one switch, **Get pre-release versions**, in place of the **Stable** and **Next** buttons. The switch takes effect without a confirmation, and an update still installs only when you select **Restart to update**. A **Pre-release** badge appears beside the version of a pre-release build, and a stable build has none. The new command `update-channel.toggle` does the same from the command palette or a key. The web and desktop apps call the release channels **Stable** and **Pre-release**. The values in the configuration and the API don't change.

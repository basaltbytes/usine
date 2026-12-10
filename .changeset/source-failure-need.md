---
"@usine/api": minor
"@usine/orchestrator": minor
---

`SourceFailureNeed` (`@usine/api/needs`) replaces `PollFailureNeed`, `PreflightFindingNeed`, and `ScheduleFailureNeed`: the overview shows one per current failure of a plugin's source, and of the core's own `usine` failures, with the ID `source-failure:<plugin>:<key>`, the plugin as `source`, and the `SourceFailure` with its title, sentence, severity, and repairs. A failed poll, a declared label that couldn't be created, and a failed schedule are failures of the `github` and `schedule` plugins (`github.poll_failed`, `github.label_not_created`, `schedule.agent_missing`, `schedule.cron_failed`, `schedule.tick_failed`), and the label failure offers a **Labels** button. A member's view leaves out a failure whose `Failure` cause names another failure of the same plugin that the view holds, and one whose `Refusal` cause a GitHub access or GitHub token entry of the view explains; every failure still marks its project. Because the IDs change, an entry that a member dismissed shows again once after the upgrade.

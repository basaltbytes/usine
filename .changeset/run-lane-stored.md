---
"@usine/engine": minor
"@usine/orchestrator": minor
---

A trigger event now stores the name of the Board lane its item was in when the event was submitted, so a task's history keeps a run under the lane it was triggered from after the lane is renamed. The lane is the one that has a label of the item at that time: for a CI fix, a label of the pull request as the failed CI left it, and a run opened by **Run again** keeps the lane of the run it repeats. For an event recorded before this version, the task read still names the lane among the current lanes that has a label the event's item had. In `@usine/engine`, `Submission`, `RunSnapshot`, and `RunSummary` add `lane`, and `usine_trigger_events` adds the nullable `lane` column. In `@usine/orchestrator`, `triggerSubmission` takes the `lanes` of the repository's Board.

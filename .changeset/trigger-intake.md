---
"@usine/orchestrator": minor
---

GitHub polling and schedule ticks hand what they observe to a trigger intake, which evaluates each item for its loops from the stream's descriptor, submits the matches, stores the item's projection, and reports a loop that can't evaluate an item as a failure of the observing source, keyed `evaluation:<loop>:<item key>`. A poll cycle and a schedule cycle no longer list these failures; Needs attention shows each one once, and it goes when the loop evaluates the item, the item is gone, or the loop is paused, removed or changed. `PollingTriggers.layer` and `ScheduleTriggers.layer` require the intake, and `evaluateTrigger` and `evaluateTriggerOnEach` read an item's labels with the labels handler of its stream's source. Dedup keys and Run IDs don't change.

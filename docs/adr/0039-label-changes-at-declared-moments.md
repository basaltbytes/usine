# usine applies label changes at declared moments

Labels move items between loops: a label that one run adds is the trigger of the next loop. When agents moved them on prompt instructions, a run could end with the item in no lane, in two lanes, or back in the lane it started from, and only a check after the run could notice.

So a loop declares every label change, and usine applies it at a fixed moment: when an attempt starts, when it ends with a question or a blocker, when CI on the pushed head passes, and for a named outcome. The agent changes no label. Its only choice is the outcome, a name that the loop declares, with the outcome marker; usine maps the name to its label change. A report without a declared outcome fails for the operator, who picks one. On a pull request loop with a CI policy, CI decides the end, and an outcome applies only when the attempt pushed no new head; an issue loop with a CI policy declares no outcome.

The declarations make each move visible in the loop definition and in the run's records, apart from the agent's own writes. A change that GitHub refuses when an attempt starts or ends is recorded and shown with the failed attempt; one refused when CI passes leaves the wait open, and usine tries again at the next poll. The agent needs no label permissions in its instructions, and a prompt edit can't change where an item goes.

## Considered options

- **Agents change labels on prompt instructions, with a check afterward**: rejected. The check finds a wrong move only after the next loop may already have picked up the item, it can't tell an intended change from a mistake, and every prompt repeats the label rules that the loop's configuration should own.
- **A CI handoff that names the labels to apply**: rejected for the same reason; the labels belong to the loop, not to each report.

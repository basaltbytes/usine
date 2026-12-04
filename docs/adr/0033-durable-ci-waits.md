# Durable CI waits

A CI wait is run state, not agent work. An attempt that pushed to a pull request ends its session, and the run stays open in `AwaitingCi` with the pull request, the pushed head, the fix loop, the deadline, and the label changes to apply when CI passes. The worker slot is released, no model runs while checks are pending, and a restart keeps the wait.

usine starts the wait from the checkout, not from the agent's report: the open pull request whose branch on origin is at the checkout's HEAD. The loop's `ci` policy, captured with the trigger event, gives the fix loop and the deadline. The label changes come from the loop's `labels.on_green` when the attempt ends, and the wait records them. A CI fix inherits them and adds its own loop's.

On a pull request loop, a head equal to the one in the trigger payload is not a passed CI: no wait starts, and the agent must name one of the loop's outcomes, or the run fails for the operator. Otherwise a fix loop that fixed nothing would send the pull request back to review.

CI on the recorded head decides the outcome:

- Green checks apply the recorded label changes, and the run succeeds.
- Failed checks, or a merge conflict that keeps checks from starting, submit one event to the fix loop through its cycle budget and approval. Once the fix is admitted, the source run closes as `HandedOff`.
- A newer head or a closed pull request cancels the wait.
- Checks pending at the deadline, or CI that ran only in part, such as a gate job that failed because the jobs it needs stayed queued, fail the run for the operator without a retry. Once CI on the same head passes, the operator applies the recorded label changes in one step.

## Considered options

- **The agent watches CI in its session**: holds a worker slot and a model session for the length of a CI run.
- **The agent hands off the pull request, head, and labels in its report**: the handoff can only disagree with the checkout, and its labels let each report choose what CI completes.
- **An automatic retry at the CI deadline**: starts an agent for stalled CI that it can't fix.

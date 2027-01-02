---
title: Message a running agent
description: Message, pause, and resume the agent of a run from its page or its drawer.
---

While an agent works on a run, you can send it a message, pause it, and let it go on.

## Prerequisites

- A running attempt whose agent has started
- Project operator access or a higher role

## Procedure

1. Open the run page, or open **Transcript** in the run drawer. The message box is below the transcript and names the agent, such as **Message reviewer**. On the run page, select another agent of the attempt in the outline to message that one.
2. Type a message and press Enter. Shift+Enter starts a new line. The message shows **Queued** until the agent reads it, after its current step.

The button at the end of the box does one thing at a time:

| The agent | Without text | With text |
| --- | --- | --- |
| Works | **Pause** | **Send** |
| Is paused, or waits for you | **Resume** | **Send and resume** |

To pause or resume with the keyboard, also while the box has text, press **Command+.** on macOS or **Ctrl+.** on Windows and Linux. The command palette has the same actions, such as **Pause reviewer**.

A run that waits for approval, a worker, or CI, or that ended, has no agent to message, so it has no box.

## Pause and resume

An agent finishes its current command before it stops, so the transcript shows **Pausing…** and then **Paused**. OpenCode stops at once.

**Resume** tells a paused agent to continue its task. The message is in the transcript.

## After you send a message

The agent reads your message after its current step, answers it, and goes on with its task. The run doesn't wait for you. If the agent ends its turn with only an answer to you, usine starts one more turn for the task, and the run takes the report of that turn. The transcript shows the answer and the work that follows.

To make the agent wait for you, select **Pause**.

An agent shows **Waiting for you** if its turn ended in one of these cases:

- An [`OperatorMessage` from the API](#use-the-api), or a message that you sent before an upgrade to this behavior, holds the agent.
- The agent only answered you, and Claude Code or OpenCode dropped the input that starts the next turn.
- Claude Code or OpenCode dropped your message that ended a hold.

The run then waits:

- To let the run go on, select **Resume**. If the agent finished its task, the run takes its report. If the agent only answered you, it continues its task first.
- To ask for more, send another message. The agent answers it and goes on with its task.

The time that the agent works on your message counts toward `max_attempt_minutes`. The time of a pause and of a hold doesn't count. The time that an agent waits for you without a hold, because the input or message for its next turn was dropped, counts.

Pauses, waits, and unread messages survive a restart of the server. The attempt shows **Operator intervened**.

## If a message isn't read

- A message that the agent couldn't read before its session ended shows **Not acted on** or **not delivered**.
- If Claude Code drops a queued message, the message shows **Not acted on**, and the agent goes back to its last answer. If the message resumed a paused agent, the agent is paused again. Send the message again.
- After a restart of the server, the run waits for the turn of a message that Claude Code hasn't read yet. If Claude Code lost the message, send it again, or set [`max_background_wait_minutes`](/reference/configuration/settings/#background-work) so that the session fails after that time. The limit applies only if Claude Code reports when it is idle.
- If a turn ends without a result and no other message can still start a turn, the session fails with "The agent session ended without an answer".

An attempt fails if its report only replies to you and the attempt produced no commit, pull request, comment, or step output. This can happen after a `Release` from the API, or after the agent waited for background work until the limit passed.

## Use the API

`POST /api/runs/{runId}/intervene` takes these actions, among others:

- `Steer` is the message that the box sends. If the agent only answers it, the agent goes on with its task in one more turn. The run doesn't wait. With `release: true`, it also ends a hold, in one step.
- `OperatorMessage` is a message that also holds the agent: when its turn ends, it shows **Waiting for you**, and the run waits for a `Release` or for a `Steer` with `release: true`.
- `Release` ends the hold. If the agent's turn already ended, the run takes its last answer as the report, also when that answer only replies to you. To let the agent continue its task instead, send a `Steer` with `release: true`, as the box does. Don't send a `Steer` and then a `Release`: if the agent answers before the `Release` arrives, that answer is the report.

See the [Operator HTTP API](/reference/operator-api/).

On the run page outline, sessions with a local checkout and local harness credential also offer a terminal icon (**Resume details**) with a copyable CLI command to resume the session locally. The command is available after the attempt ends, with any outcome. Until then, **Resume details** shows **Available after the attempt ends.** Gateway-authenticated Codex sessions omit this action because a local terminal does not have the gateway credential.

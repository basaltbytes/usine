---
title: Message a running agent
description: Take over a live child session on the run page and release it after a response.
---

Send guidance to a live agent session while keeping the attempt's transcript intact.

## Prerequisites

- A running attempt with a live child session
- Project operator access or a higher role

## Procedure

1. Open the **run page** (from the run drawer, select **Open run page**; the live session composer is on the run page, while the run drawer hosts the supervisor message box).
2. Select the active attempt in the outline, locate the composer below the transcript (**Message this child**), and type your guidance. Press Enter to send or Shift+Enter to insert a new line. Sending a message places a **hold** so an idle session waits for your release before returning its result; a busy session queues the message until its next delivery point.
3. Read the agent's reply and delivery status. Select **Pause session** to interrupt active work if needed.
4. Select **Release child** when the session can finish and return its final result to the coordinator.

## Check the result

Confirm that your message appears in the transcript and the attempt displays **Operator intervened**. Wall-clock runaway limits pause while a session is held (token limits still count). Holds, pauses, and unread messages survive an orchestrator restart.

If a held child replies to you without producing any commit, pull request, comment, or step output, the attempt fails once you release it. Messages that could not be delivered before a session ended show **Not acted on**. See the [Operator HTTP API](/reference/operator-api/) for programmatic steering.

On the run page outline, sessions with a local checkout and local harness credential also offer a terminal icon (**Resume details**) with a copyable CLI command to resume the session locally. Gateway-authenticated Codex sessions omit this action because a local terminal does not have the gateway credential.

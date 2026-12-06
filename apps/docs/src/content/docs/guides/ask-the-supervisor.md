---
title: Ask the supervisor
description: Start a conversation with the supervisor from any page, follow its answer, answer its permission requests, and see which conversations have unread activity.
---

Ask the supervisor about runs, tasks, and the source of a project or the whole instance, or ask it to act on them. A turn reads with the access of the member who posted the message. On an instance with a local worker, the supervisor runs on the orchestrator host with the harness's own tools, as a local attempt has them, and only instance admins can ask it; for other members, the inbox shows the reason in place of the message box. When it calls an operation that changes the factory, such as a retry or a board move, usine runs nothing and stores a permission request that a member answers, unless a standing grant covers the call. A conversation on a project asks only for operations in that project; ask for an upgrade or a worker operation in a conversation on the instance. See [Permission requests](/reference/operator-api/#permission-requests).

## Prerequisites

- A [supervisor](/reference/configuration/settings/#supervisor) configured. On an instance with a local worker, it runs on the orchestrator host with the harness's own login, such as the one that `claude auth login` sets, as local attempts do, and needs no container runtime. Without a local worker, it runs in a container: the host needs Linux with Docker or Podman, macOS with Docker Desktop, or Windows through WSL2, and a credential for the harness on a worker gateway or connected in **Settings > Provider connections** or with [`usine login`](/reference/cli/#usine-login-and-usine-logout). See [Where the supervisor runs](/reference/configuration/settings/#where-the-supervisor-runs) and [Host requirements](/reference/configuration/settings/#host-requirements).
- Project operator access or a higher role to post, or, on an instance with a local worker, the instance admin role. Project viewers can read a project's conversations.
- To configure the supervisor, use the **Supervisor** section of setup, `/setup` after setup, or `usine config edit settings instance`. With [`web_pages: essential`](/reference/configuration/settings/#web-pages), the inbox appears only while the supervisor is ready.

## Procedure

1. Select the conversation icon at the right of the page header. The supervisor inbox opens over the current page, with the conversations you can read.
2. Select **New conversation**, then choose the **Scope**: the instance, or a project you can operate on. The project of the current page is chosen first.
3. Type a question and press Enter. Shift+Enter starts a new line.
4. Follow the turn. Its text appears while it runs, and the tool calls between two texts fold into one line that says what they did and how many failed. While the turn runs, a line under the fold shows the running call. The answer follows as Markdown. Select a fold to list its calls, then select a call to see its input and result.
5. Post a follow-up in the same conversation. A message posted while a turn runs is queued and runs after it.

To stop the running turn, select **Stop**, the square button that replaces the send button while a turn runs and the message box is empty. Typing in the box brings the send button back, and Enter always sends. To cancel a queued turn, select **Cancel turn** on its row, then **Confirm cancel**. The events that a stopped turn produced stay in the conversation.

## Open what an answer names

The turn's texts, its answer, and the messages of the conversation link what they name:

- A task on the project's board, written `#<number>` or `<owner>/<name>#<number>`, shows as a chip with the mark, number, and title of the issue or pull request that the text names, and the task's status, in the colors of the Tasks list. It opens the task page. In a sentence, the chip cuts a long title and shows it whole in a tooltip; the status is never cut. In a table cell, the chip shows the mark, the number, and the status mark, and its tooltip shows the title and status. The chip follows the board, so a task that closes or moves to another status shows its current state without a reload. A number that no card has opens the issue or pull request on GitHub.
- A table that is wider than the conversation scrolls sideways.
- A run on the board, written as its ID, shows its state mark and loop, and opens the run page. Another run ID, such as an older closed run's, is a link to its run page.
- A source line, written `<owner>/<name>/<path>:<line>` in a code span, opens that line on GitHub at the commit that the turn read.
- A loop, agent, or worker name in a code span opens its configuration page, and a label of the repository shows as its badge.
- A link to a page of usine, such as `/projects/<project>/tasks`, opens in the same tab. A link to another site opens in a new tab.

A reference inside a code block, a task in a project you can't read, a path outside the source that the turn read, and a link to an unknown page stay text. An instance conversation has no project, so only `<owner>/<name>#<number>`, source lines, and loop, agent, and worker names link there. Run transcripts and agent questions link tasks, runs, labels, and names the same way, with `#<number>` in the run's repository.

## Answer a permission request

A permission request appears in the turn at the place of the call that made it, with a peach border while it waits. It shows the operation, its target, its project or **Instance**, and its arguments; long arguments are folded under **Arguments**.

1. Read the operation and its arguments. usine runs the call with exactly these arguments.
2. Select an answer:
   - **Allow once** runs the call as you.
   - **Allow always for** the project runs the call and stores a standing grant: later calls of the same operation in that project, from any conversation, run without a request.
   - **Deny** runs nothing.

   An operation outside a project, such as an upgrade, an operation that sends text to a coding agent, such as an operator message, a pull request merge, and a configuration write offer **Allow once** and **Deny** only. A loop check is in the project of the draft's loop, so in a project it also offers **Allow always for** the project. Without the access that the operation needs, the request says what answering needs and has no answers. With `web_pages: essential`, every request offers only **Allow once** and **Deny**.
3. Check the outcome under the request: who answered, then **Ran** with the operation's **Result**, **Failed** with its error, or **Interrupted by a restart, outcome unknown**. A call that a standing grant covered shows **Allowed by a standing grant from** the member who created it.

When every request of the turn has an answer, a message from usine lists the outcomes, and the supervisor's next turn starts with them. A request that another member answered first returns an error and changes nothing.

## Review standing grants

Open **Access**, under the project. The page lists each standing grant of the project, with its operation, the member who allowed it, when, and when a call last ran under it. **Inactive** marks a grant whose member lacks the access that the operation needs; calls of that operation wait for an answer again. To revoke a grant, select **Revoke**, then **Confirm revocation**. **Allowed calls**, on **Instance > Settings > Access**, lists the calls that supervisor turns ran, latest first, with who allowed each, the grant that covered it, and its outcome; **Open** opens its conversation.

With `web_pages: essential`, the page is hidden, and grants created earlier still apply. To revoke one, find its ID in the response of `GET /api/supervisor/grants` and send `DELETE /api/supervisor/grants/:grant` with it, or set `web_pages: all` and use the page.

## Check the result

The inbox lists conversations by latest activity, newest first. Each row shows the title, the scope, who started the conversation, how long ago it last changed, the start of its last message, and the last turn's state while it is queued, running, or failed. A dot and a bold title mark a conversation with activity you haven't read: an answer, another member's message, or a failed turn. Your own messages never mark a conversation unread. Opening a conversation marks it read, and so does new activity while it is open. The conversation icon in the page header shows how many conversations are unread.

In the list, the arrow keys or J and K move between rows, and Enter opens one. Escape goes back to the list, then closes the inbox. **Conversations** in the sidebar opens the same inbox as a full page. The URL has a `conversation` parameter, so a reload or a shared link opens the same conversation.

A turn that the orchestrator was running when it restarted shows **Failed** with **The orchestrator restarted during the turn**. Post the question again. A turn that stops on an unexpected error shows **Failed** with **The supervisor stopped on an unexpected error**, and the conversation goes on with its next queued message. The orchestrator log has an error line, `Supervisor turn died`, that names the error and its message. If the inbox says **Supervisor not set up**, the reason names what the host lacks, such as a harness login on the orchestrator host, or a container runtime for the supervisor sandbox. With read access only, a conversation has no message box. See the [operator API](/reference/operator-api/#conversations).

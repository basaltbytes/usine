---
title: Ask the supervisor
description: Start a conversation with the supervisor from any page or run drawer, follow its answer, and answer permission requests.
---

Ask the supervisor about runs, tasks, and repository source code for a project or the entire instance, or ask it to perform operator actions. Each turn reads with the posting member's access. When the supervisor requests an action that modifies the factory (such as retrying a run or moving a board card), usine stores a permission request for a member to allow or deny unless a standing grant covers it.

## Prerequisites

- A configured [supervisor](/reference/configuration/settings/#supervisor) (set up in `/setup` or via `usine config edit settings instance`). On an instance with a local worker, the supervisor runs on the orchestrator host using the local harness login (no container runtime required) and only instance admins can post messages. Without a local worker, the supervisor runs in a sandbox container and needs Docker or Podman plus a model credential on a gateway or in **Instance > Settings** (**Provider connections**) or via [`usine login`](/reference/cli/#usine-login-and-usine-logout). See [Supervisor placement](/reference/configuration/settings/#supervisor-placement) and [Host requirements](/reference/configuration/settings/#host-requirements).
- Project operator access or higher to post (instance admin on instances with a local worker, except for turns on your own computer); project viewers can read project conversations.
- With [`web_pages: essential`](/reference/configuration/settings/#web-pages), the supervisor inbox and **Conversations** appear only while the supervisor status is **Ready**.

## Procedure

1. Start a conversation from either place:
   - Select the conversation icon at the right of the page header to open the supervisor inbox, select **New conversation**, and choose **Scope** (the instance, or a project you can operate on; the current project is preselected).
   - Or open a **run drawer** and type directly into **Message the supervisor about this run** at the bottom to start a conversation anchored to that run.
2. Type a question and press Enter (Shift+Enter inserts a new line).
3. Follow the response as Markdown renders during the turn. While the turn runs, its status shows the latest line of reasoning when available. Expand a summary to read the full reasoning text the harness supplied and see the tool calls in order. The summary names operations and their targets, such as a task number or lane, and shows how many calls failed. Expand a call to see its full subject, input, and output. Select **Raw details** for the recorded payloads.
4. Post follow-up messages in the same thread; messages sent while a turn is active queue and run in order.

To run your turns on your own computer with your Claude Code or Codex sign-in, see [Run the supervisor on your computer](/guides/run-the-supervisor-on-your-computer/). **Runs on**, below the message box, then lists your computers. A turn that shows **Waiting for `<computer>` to connect.** starts when that computer connects, and one that shows **Waiting for `<computer>` to finish another conversation.** starts when one of its turns ends.

To stop an active turn, clear the input box and select the square **Stop** button. To cancel a queued turn, select **Cancel turn** on its row and confirm. To cancel a turn that waits for a computer, select **Cancel**.

If an admin removes the member who posted a message, or the device token that posted it is revoked or expires, the running turn stops at its next usine tool call, or within about 30 seconds. usine also checks before it accepts the answer. The turn fails with the reason, such as "The token that posted this message was revoked or expired.", and stores no answer. If the member only loses some permissions, the turn goes on, and usine refuses the calls that need them.

## Continue after a new session

Each turn continues the harness session that the previous turn saved. When no saved session can be reopened, for example because the saved session was removed or the supervisor now runs in another directory, the turn starts a new session. usine then sends the supervisor the earlier messages of the conversation with your new message, and a line above the turn says so:

> The supervisor started a new session. Earlier messages were sent again, without tool results.

The supervisor reads each earlier message with its author, and each earlier answer. It doesn't read the results of earlier tool calls or the content of earlier attachments, only the attachments' names. If a later turn needs one of those files, attach it again.

usine sends the newest messages, up to 100,000 characters in total, and tells the supervisor how many older messages it left out. If the latest earlier message alone is longer than that, usine sends none of them, and the line says so:

> The supervisor started a new session without the earlier messages, because the latest one is too long to send again.

If the turn fails or you stop it before the new session is confirmed, the line says that the earlier messages might not have been sent:

> The turn ended before the supervisor confirmed its new session. Earlier messages might not have been sent again.

## Attach images and files

Paste a screenshot into the message box, drop files onto it, or select **Attach files**. You can attach up to eight files totaling 2 MiB per message, including the first message in a conversation. Select a filename to remove it before sending.

Each conversation accepts up to 64 attachments totaling 12 MiB. If a message fails to send, unused uploads count toward the limit for about 15 minutes. Start a new conversation if you need to send more files.

Everyone who can read the conversation can download its files. Review screenshots and logs for secrets before sending them. The thread shows thumbnails for PNG, JPEG, GIF, and WebP images. Select the download button below an image or next to a filename to save the file.

The supervisor receives images and PDFs directly when the harness supports them and the file signature matches the declared type. For other files, the prompt includes a path in the turn's workspace. Attach a file again if a later turn needs to open it.

## Check token usage and cost

The conversation header shows the total tokens and estimated cost in US dollars. **Last turn** shows how much the most recent turn with a usage report added. The figures stay visible while the next turn runs.

Hover over the token count or tap it to see exact counts. With a keyboard, focus the count and press **Enter**. When the harness provides a breakdown, the popover lists input, cache writes, output, and cache reads for the conversation. The total excludes cache reads.

The figures appear after the first usage report. Prices appear only when the harness reports them.

## Check the context window

The small ring beside the send button of the message box shows how much of the model's full context window the latest request used. It fills clockwise. To see the input token count and the window size, hover over the ring or move the keyboard focus to it. In the desktop app, the ring is below the message box, at the right end of the line with the **Send** and **New line** keys. The input count includes cache reads and writes. The used share can decrease when the harness compacts the conversation.

The ring appears only when the latest usage report includes both counts.

## Post from a script

[Create a device token](/guides/create-a-device-token/) for a member who can post in the conversation's scope. The local admin token has no member identity, so the server refuses its messages with HTTP 403 `access.denied` and `data.reason` set to `member_required`.

Set `USINE_TOKEN` to the member's device token. To start a [conversation](/reference/operator-api/#conversations), replace the URL and project ID in this example with your own.

```sh
curl --fail-with-body https://usine.example.com/api/conversations \
  -H "Authorization: Bearer $USINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"scope":{"_tag":"Project","project":"alpha"},"message":{"body":"Which runs need attention?"}}'
```

Use the returned `conversation.id` in `GET /api/conversations/:conversation` to read the answer and in `POST /api/conversations/:conversation/messages` to send a follow-up.

If you restrict **Operations** on the device token, the same limits apply to the supervisor's reads on each turn. Allow the operations the script and the supervisor need.

- To start a thread, allow `conversation.startConversation`. To send follow-ups, allow `conversation.postMessage`.
- To upload files for follow-ups, allow `conversation.uploadAttachment`. To download files, allow `conversation.conversationAttachment`.
- To read the answer, allow `conversation.conversation`. If the script reads turn events instead, allow `conversation.conversationEvents`.
- For the question above, allow `operator.desk` so the supervisor can see which runs need attention. Add `operator.detail` if it needs to inspect individual runs.

## Links in answers

Supervisor answers, messages, and run transcripts automatically link recognized references:

- **Tasks** (`#<number>` or `<owner>/<name>#<number>`): render as live status chips that open the task page (or open GitHub if no board card exists).
- **Runs** (run IDs): render with their state mark and link to the run page.
- **Source lines** (`<owner>/<name>/<path>:<line>` in inline code): open that line on GitHub at the commit the turn inspected.
- **Entities and labels**: inline code matching a loop, agent, or worker opens its configuration page (except hidden pages in essential mode); matching repository labels render as badges.
- **Internal and external URLs**: usine paths open in the same tab; external links open in a new tab.

Markdown images appear as links. Your browser loads an image only when you follow its link.

References inside fenced code blocks or outside your read scope stay plain text.

## Answer a permission request

**Needs attention** lists the waiting requests you can answer. Select **Open conversation** to review a request. The entry disappears when a member answers it, and has no **Dismiss**.

Pending permission requests appear inline with the operation, target, scope (**Instance** or project), and arguments. Project maintainers can allow changes to their project's lanes. Changes to other project settings require an instance admin.

To create a GitHub issue, tell the supervisor which project repository to use and what to file. If you want to start work, name a writable lane in the same message. The supervisor uses `createIssue`, and usine checks the repository and lane before asking for permission. Review the title, full body, and destination. **Allow once** publishes the issue with the lane's labels. The outcome links to the issue on GitHub.

For a [board move](/guides/move-a-task/), usine checks that the item is on the board and that the destination accepts moves before asking for permission. usine checks the board again when the move runs. If the lane is missing, ambiguous, or read-only, the supervisor receives the writable lane IDs and can correct the move in the same turn. If there are no writable lanes, [configure a lane with a label source](/reference/configuration/projects/#lane).

1. Review the operation and exact arguments.
2. Choose an action:
   - **Allow once**: runs the operation once as you.
   - **Allow always for `<project>`**: runs the operation and creates a standing grant so future calls to that operation in the same project run without prompting. (Instance-level operations, agent messages, issue creation, pull request merges, configuration writes, and all requests under `web_pages: essential` offer **Allow once** and **Deny** only.)
   - **Deny**: cancels the operation.
3. Check the recorded outcome beneath the request (**Ran**, **Failed**, or **Interrupted by a restart, outcome unknown**). Once every request in the turn has an answer, the supervisor resumes with the outcomes.

If an approved call fails, the conversation shows the error message from the operator API when available. Check the target before you try again after an unexpected failure.

The supervisor receives the failure in the follow-up turn. When the combined outcomes exceed 48,000 characters, the supervisor can read each stored result or error separately.

## Review standing grants

Open `<Project> > Settings > Access` to list a project's standing grants, including the operation, granting member, and last-used time. Grants whose member lacks the required role appear as **Inactive**. Select **Revoke** and **Confirm revocation** to remove a grant. **Instance > Settings > Access** lists **Allowed calls** across the instance with links back to their conversations.

With `web_pages: essential`, Settings pages are hidden while earlier standing grants still apply; switch temporarily to `web_pages: all` (or use `GET /api/supervisor/grants` and `DELETE /api/supervisor/grants/:grant`) to revoke a grant.

## Check the result

Open the header inbox or **Conversations** in the sidebar to see threads sorted by latest activity, with unread badges and keyboard navigation (arrow keys or `J`/`K`, Enter, Escape). Each open conversation updates the `?conversation=` query parameter for sharing or reloading. The header of a conversation about a run links the run's short ID to its run page.

The header shows how many conversations have unread activity for you. Opening a conversation marks it read. When you return to another tab or window, the header and any open inbox refresh your unread state. While live updates are connected, an idle conversation makes no periodic requests. When the conversation changes, the page fetches only events after the last one it received.

If an orchestrator restart interrupts a turn, it displays **The orchestrator restarted during the turn**; resend your message to retry. If the harness reaches a usage limit, the failed turn shows the harness's message, and when the limit resets if the harness reported it.

If usine can't save the conversation after an answer, for example because the disk is full, the turn fails, but the whole answer stays in the conversation. The failed turn shows the storage error after this text:

> The answer above is complete, but usine couldn't save the conversation, so a later turn may not remember it.

If usine can't store the end of a turn after several tries, the turn stays **Running**. It runs again before the next message of the conversation, or when the orchestrator restarts. To skip it, select **Stop**.

If usine can't store the events of a running turn, it stops the turn, which fails with **usine couldn't store the turn's events.**

If the inbox shows **Supervisor not set up**, check the displayed reason (such as a missing harness login or container runtime) at `/setup`. See [Conversations](/reference/operator-api/#conversations) in the API reference.

## Archive and filter conversations

To take a conversation out of your list, point to its row and select the archive button, or right-click the row or select its three dots, and select **Archive**. The conversation leaves the list at once, and returns with an error if the server refuses. It is archived only for you and marked read. You can archive any conversation you can read. When someone posts a message or a later turn fails, the conversation returns to your list.

The same menu has **Open** and **Copy link**, which copies an address that opens the conversation. While the menu is open, press the letter beside an entry to select it.

To see your archived conversations, select the filter button before **New conversation** and select **Archived**. To return a conversation to your list, select the unarchive button on its row, or open the row's menu and select **Unarchive**.

The filter button also narrows the list to **Unread** conversations, to **Instance** conversations, or to one project. Filters combine, and the button uses the accent color while one is on. To turn every filter off, select **Clear filters** at the end of the menu. Under **Unread**, a conversation you open stays in the list until you change the filters. Reloading the page clears the filters.

## Start turns from events

By default, no event starts a supervisor turn. An instance admin can create a **Supervisor rule** under **Instance > Settings**. Give the rule a unique name, choose the instance or a project, and enter a stream, a CEL condition, and an instruction. Save the rule paused. To start it, edit it again, clear **Paused**, and save.

For example, these two rules in `usine.yaml` ask about a project's failed runs and pull requests ready to merge in one repository.

```yaml
rules:
  - name: explain-failures
    scope: { _tag: Project, project: widgets }
    paused: true
    trigger:
      on: usine.need
      if: 'kind == "RunFailureNeed"'
    instruction: Explain why this run failed and suggest a next step.
    max_cycles: 3
  - name: check-merge
    scope: { _tag: Instance }
    selector: { repos: [acme/widgets] }
    paused: true
    trigger:
      on: github.pr
      if: 'item.labels.nodes.exists(label, label.name == "ready-to-merge")'
    instruction: Summarize the review and check whether this pull request can merge.
```

Rules use the same [streams and CEL conditions as loops](/reference/configuration/loops/#factory-streams). Choose an item stream that needs no extra settings. For `usine.need`, the condition can read `kind`, `need`, `run`, and `subject`. Supervisor permission requests never trigger a rule. The optional selector narrows the scope to the listed `repos`, repositories with any of the listed `tags`, or both. A need without a repository can match only an instance rule without a selector.

A turn uses the current access of the member who last saved the rule. **Inactive** means that the rule lacks a member who can post in its scope. For example, an import from the local CLI carries no member identity. Edit and save the rule as a signed-in member to take responsibility for it. **Not loaded** means that usine can't use the rule, most often because the plugin of its stream isn't loaded. The rule starts no turn. Select **Edit** to read the problem. When the plugin loads again, the rule works as before, without an edit. Each tool call uses the same access checks, standing grants, and permission requests as a conversation you start yourself.

The turn appears unread in the inbox for members who can read the scope. It uses the newest conversation anchored to the run or item in that scope, or starts one. While an event turn is queued or running, later matches wait. Matches with the same scope, anchor, and member credential share the next message. Pausing stops new turns and drops pending matches. Turns already queued or running finish with the original member's access checks.

If usine can't read the saver's access, it keeps pending matches and retries. If the supervisor refuses a post, other conversations can still receive turns.

Rules skip changes caused by supervisor actions. For example, if the supervisor retries a run, rules skip events for that run through the first needs snapshot that shows it has finished. If you retry the same run later and it fails again, that failure can start a new turn. When the supervisor reruns a workflow, rules skip updates to the linked pull requests on that commit through the first observation of settled checks. A push to a new commit can still trigger a rule.

Each rule can queue up to `max_cycles` turns per item (default 3) between cycle budget resets. To limit all rules together, set **Supervisor event turns per day** in **Instance > Settings**. The count resets at midnight UTC. Matches over either limit are skipped. Member messages and replies to permission requests don't use this budget.

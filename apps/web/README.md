# @usine/web

In the supervisor composer, paste a screenshot, drop files, or select **Attach files**. Select a filename to remove it before sending. Posted messages show image thumbnails and a download button for each file.

The usine web UI. The package ships a static build in `dist` and exports `webSecurityHeaders(apiOrigin?)`. The server installs this package at its own version and serves it by default.

To host the UI separately, copy `dist` to a static host on the same site as the server. Serve `index.html` for client routes, set the headers returned by `webSecurityHeaders("https://usine.example.com")` on the shell and assets, and serve `{"api":"https://usine.example.com"}` at `/usine-client.json`. Set the public UI origin with `usine up --ui-url https://app.example.com`. A missing or malformed settings file stops startup before any API request. The client sends cookies with requests to that API and reads CSRF from the session response.

The run transcript shows each loop effect alongside the attempt that triggered it. For failed deliveries after commit, Needs attention offers **Send again** for webhooks and **Retry label change** for closing labels.

Provider connections distinguishes subscription tokens that cannot refresh from logins with missing refresh metadata. In the subscription's info popover, Claude setup tokens show **Not included with token** for expiry and **Not applicable** for last refresh, with a reminder to replace the login before expiry. Reported OAuth dates show there; destinations that omit refresh capability retain **Not reported** for missing dates.

Harness labels, pool labels, and saved-session resume commands load from `GET /api/configuration/capabilities` through the shared configuration capabilities query. The UI uses each command’s home variable and gateway availability metadata when rendering resume details. A transcript's plan-window meter appears once the pool labels load, under the pool's ID if the catalog doesn't declare it.

## Run and task links

The run header uses the source's item reference and links to issues the agent opened. A task's `openedBy` field links back to the run and its source item. Invalidate repository reads from the change target's `repository` field. Item keys are opaque.

## Issues and pull requests

A task is named after its originating item: the earliest issue, or else, for a task with no issue such as a Dependabot pull request, the earliest pull request. Every page titles a task or run with that item's mark and title, so a pull request number is in a title only for a task without an issue. The task's other pull requests appear as marks beside it, never in the title.

A mark is the item's GitHub icon and number in GitHub's state colour: an issue icon or a pull request icon, open, merged, or closed. It links to the item on GitHub, and its tooltip says the kind, number, and state, such as `Pull request #530, closed`. A mark inside a row, card, or entry that opens something else doesn't link. While a state is unknown, the mark shows the kind's icon in the muted colour.

A task whose run stored a `balade.walkthrough` output opens on **Walkthrough**, which renders the pull request's newest walkthrough with `WalkthroughView` from `@balade/viewer`, in a chunk that loads with the tab. `features/tasks/components/balade.css` maps the app's tokens onto the viewer's for both the walkthrough and the diff. The `tab` and `section` search parameters of the task route select the tab and the walkthrough section; the viewer tracks the section in the root's scroll container, which has `data-scroll-root`. **Result** lists the other outputs through a renderer registry keyed by type, with a JSON download for a type without a renderer. The reader and its fixtures share `WalkthroughContent` in `features/tasks/lib/outputs.ts`. It pairs the compiled payload with the Markdoc source. `viewer.browser.test.tsx` renders a hostile payload under the web UI's Content-Security-Policy from `security.ts`.

Each pull request on the task page has a **Changes** disclosure. **Compare** selects the whole pull request or an attempt with new commits between its recorded checkout base and pushed head. It shows plain text when no attempt comparisons are available. Files start collapsed, show added and removed counts, and mark test and generated files. Missing and truncated patches and GitHub's file-list limits are reported in the view. The latest polled checks and review decision appear only for the whole pull request. Long file paths wrap on phones. Older open PRs refresh once on the next poll to record their comparison bases. Commit-based reads remain cached while navigating and do not poll GitHub.

## Needs attention

When a cloud provider refuses a worker’s quota, Needs attention shows the provider message and suggests requesting a limit increase in its console, choosing a smaller `server_type` (`size` on Boat), or freeing capacity. Runs waiting for that worker to create their machine show the worker and refusal on their board cards and run pages. The entry’s **Details** menu opens the full provider message and recovery steps on desktop and phones. Machine creation keeps retrying with backoff; a successful creation clears the warning. Dismiss hides the entry while the affected runs keep their waiting reason.

The bell at the right end of every page header shows the open count. It opens a 400px notification tray on desktop and a full-width bottom sheet on phones, capped at 70% of the viewport height with a scrolling list. Entries are grouped by kind, with a count per group. Each row has two lines: the linked item and title beside the primary action, then the loop, project, and recorded age when available. Worker rows show the worker and diagnostic context. The row menu contains secondary actions, including **Open run**, **Cancel run**, and **Dismiss**, when available. For a run without another primary action, **Details** opens its drawer. **View all on Overview** opens the full list, which uses the same rows. The sidebar shows the same total beside **Overview** and a count per project.

Enter or Space opens the tray, Tab moves through links and actions, and Escape closes it and returns focus to the bell. The count and list update from live overview data. An empty tray shows **Nothing needs attention** and the bell has no badge.

Every entry has **Dismiss** in the row menu. It leaves attention lists, counts, and badges immediately after the acknowledgement saves. The overview's **Dismissed** section is collapsed by default and offers **Undo** for each acknowledged entry. A changed finding, count, or failed attempt appears again. Run drawers, run pages, and board cards retain the underlying states and actions: dismissal does not approve a run, resolve a failure, or reset a cycle budget.

Entries:

- **\<pool\>: rate window at \<percentage\>%**: the login, primary or secondary window, percentage used, and reset time from the pool's latest stored report. Each window appears at 80% while its reset is in the future and clears at reset or when a newer report falls below 80%. **Dismiss** and **Undo** apply. Older reports and gateway credentials can show **Login unavailable**. Scheduling continues independently of these warnings.

- **<worker>: preflight failed**: the startup or retry error for a worker that takes no new attempts, with **Open worker**. The entry clears when preflight passes and scheduling resumes.

- **Approval**: the loop and the task's name, with **Approve** and, in the row menu, **Cancel run**. While any screen cancels the run, **Cancel run** is disabled and names it (`Canceling…`). An approve from the drawer or run page removes the entry before the overview refreshes. A refusal because the run changed state, for example after approval from the drawer, shows only in the drawer and run page; the entry leaves with the refresh.
- **\<loop\>: blocked** or **Question from \<loop\>**, with the agent's blocker or question. **Mark resolved** (**Mark answered** for a question, in its drawer and run page) lets the run's loop act on the item's newest state.
- **GitHub refused push**: an HTTP 403 for an attempt’s single-repository installation token. The run page and Needs attention show the repository, refused ref, and GitHub’s diagnostic. The run also shows the retained checkout.
- **Failed run**. **Mark resolved**, in its drawer (from **Needs attention** or **Run history**) or run page, clears the warning and its project and board attention, across reloads and restarts, and keeps the outcome, attempt details, transcript, and retry controls. A later failed attempt raises it again.
- **Cycle budget used up** on an item, with the most recently blocked loop in the row. A later blocked event, including one from another loop, raises a dismissed entry again. Repeated polling of the same blocked events preserves dismissal. **Details** in the row menu shows completed rounds and each loop's run count in both the tray and Overview. **Reset cycle budget** records an explicit answer; the runtime fetches current trigger input before opening more work.
- **Child-session budget used up**, with the configured and attempted counts, also shown in the drawer and reader.
- **Loop file not loaded** or **Agent file not loaded**: a file that failed to load at startup or reload, with the reason, until fixed and reloaded.
- **Worker not configured**: a worker no longer in **Instance > Workers** that has recorded attempts, with **Details** in the row menu to show their count and the full recovery instructions in both the tray and Overview. Startup doesn't reconcile them. Add the worker back in **Instance > Workers** and restart `usine up`, or choose **Discard leftovers** and confirm it to stop tracking them. The discard removes the attempts' Codex homes from an SSH worker that usine recorded, and leaves their checkouts for you to remove. While attempts a reload left there still run, the entry says how many (`2 attempts still running on it. Discard the leftovers after they end`), and **Discard leftovers** is disabled with the reason until the last ends. A refused discard, for example because the worker is declared again, shows the reason.

A failed run, question, or blocker on an item that is closed or merged isn't listed and doesn't mark the project or its card; the run stays under **Recent runs** and in its drawer, which marks the item closed or merged. A cycle budget entry leaves at the first poll after its item closes or merges. A run in a repository that `usine.yaml` no longer lists isn't listed either, since it has no project to mark.

## Overview

The first screen, at `/`:

- **Statistics**: a switch between `7 days`, `30 days` (the default), and `All`, then four blocks about the tasks done, a task being done when its pull request merges. **Tasks done**: the count, the median time in usine from the first run's opening to the last run's close, and the median price of the priced tasks, over a dot per task by merge day and time on a log scale with the median as a line; a dot opens its task, and windows counted per week show tasks per week over the median per week. **Time per task**: a bar that splits a task's time between the loops and waiting, then one line per loop such as `finish-pr about 15 min`. **First time right**: the share of tasks with no second round and the operator actions per task, each with a sparkline. **Tokens per task**: the median tokens and the split by loop. One line under the blocks names the tasks left out, such as `19 tasks before 19 Oct lack timing and are left out`. **Details**, collapsed, holds the run statistics and reads them only once opened: runs closed, median run and attempt time, runs in one attempt, runs closed per day by outcome, Needs attention entries per day with their waits, a table of runs per loop or agent or attempts per model, attempts per run, queue wait, and slot use per worker. A window without a task done says so in one line, such as `No tasks done in the last 7 days`. Switching windows dims the previous figures until the next arrive. Each chart's values are also in a table or label for screen readers.
- **Needs attention**, or `Nothing needs attention` with the time of the last finished poll.
- **Running**: one row per attempt in flight: the task's name, loop, agent, worker, start time, last activity, and open connectivity warnings in yellow.
- **Stalled**: one row per item a loop's trigger matches with no running attempt, named by its task, with a reason such as `Canceled 2d ago, unchanged since` and the one applicable action: **Approve**, **Mark answered**, **Mark resolved**, **Reset cycle budget**, **Retry**, **Run again**, or **Resume**, which the server picks; a member who may not take it sees it disabled with the reason. A queued run whose machine a provisioned worker is creating reads `Creating a Hetzner machine, started 2m ago` instead of waiting for a slot. Below `md`, the loop, reason, and action stack under the item.
- **Recent runs**: the last 10 closed runs, with outcome and the pull request the run opened, unless it names the task.
- One line with each worker's slots in use and last preflight. A provisioned worker adds the count of its machines, if any, and while machine creation is paused, the failure and the next try in red, such as `Machine creation failed: quota reached. Next try at 19:46`.

A row about a run opens its run page. Empty blocks say what they would list, and loading blocks show skeleton rows. With no project configured, the **No projects** block has a **New project** button for instance admins.

Statistics Details defines first time right as no loop succeeding twice on the same item, including rebase loops. Worker utilization uses configuration revisions to account for slot changes over the window; revision 1 supplies the count before recorded history. The slot count beside each meter is the current count.

The Overview's run statistics show the median failure-to-answer time, with separate retry and resolution medians. The first recorded answer counts once, including when a resolved failure is later retried.

## Essential pages

With `settings.web_pages: essential`, every member, including instance admins, sees only Overview without **Statistics**, each project's **Board** and **Tasks** list, task pages, and run pages, and the supervisor inbox while the supervisor is ready. The sidebar omits the **Instance** group and each project's **Loops**, **Access**, **History**, and **Settings**, the session menu keeps only **Sign out**, and the command palette lists none of those pages. Overview doesn't request statistics, and its **No projects** block has no button. Needs attention rows have no **Open worker** or **Settings** button, and loop, agent, and worker names in Markdown render as code without a link. A permission request offers **Allow once** and **Deny**, without **Allow always for**, since the project's **Access** page, which lists standing grants, is hidden.

While `GET /api/conversations/status` returns `ready`, the header has the inbox button, the sidebar has **Conversations**, `/conversations` shows the inbox, and `?conversation=` opens the sheet. Otherwise all four are hidden, the root route ignores `?conversation=`, no page requests `GET /api/conversations`, and `/conversations` shows **Supervisor not ready** under a warning icon, with the status's reason and `An instance admin sets it up at /setup.` A status change applies without a reload: an open sheet closes and keeps `conversation` in the URL, and opens again once the status is `ready`.

`src/hooks/use-web-pages.ts` holds the rule. `showsView(webPages, view, supervisorReady)` returns whether the web UI shows a view: `essential` hides the `configuration`, `project-configuration`, `members`, and `tokens` views, and the conversations view unless `supervisorReady`. `useSupervisorReady(enabled)` reads the status only under `essential`, so `all` makes no status request; `Shell` calls it, so it observes the status and a `configuration` change notice refetches it. `loadShowsConversations(queryClient)` makes the same decision in the root and `/conversations` loaders, and counts a failed status read as not ready. `useShowsView(view)` reads the setting from the overview, and every link into one of those views asks it about the view it points at. `showsStatistics(webPages)` decides Overview's **Statistics**. `Shell` renders `PageNotShown` instead of the outlet for a hidden view. **Page not shown** names the setting and `usine config edit settings instance`, or for the conversations, the supervisor's status and `/setup`; the URL stays as it is. The overview refreshes on `configuration` change notices, so a saved change switches open pages without a reload. `/setup` and `/sign-in` render outside the shell and don't change.

## Sidebar

**Overview** and **Conversations** are the first rows, followed by two groups.

**Projects** has one row per project, by display name. Hover over a project with several repositories or focus its link with the keyboard to see the repository count. The project in the address, and the only project when there is just one, lists four pages under it: **Board**, **Tasks**, **Loops**, and **Settings**. **Settings** has three tabs above the page, **General**, **Access**, and **History** (`SettingsTabs` in `components/configuration/navigation.tsx`), and its row is highlighted on each of them. Other projects show no pages under them; selecting one opens its board. Instance admins get **New project**, a plus button on the group label, which opens the project creation form at `/projects/new`.

**Instance** replaces the former **Configuration** group and has **Agents**, **Workers**, **Plugins** (for an instance admin), **Members**, and **Settings**, with the same three tabs. The session menu in the footer has **Tokens** and **Sign out**.

Members who aren't instance admins get **Loops** and **Settings** under a project, without the **History** tab, and **Settings** under **Instance** with only the **Access** tab; the other **Instance** pages are for instance admins. The open page's row is highlighted.

## Board

At `/projects/<project>`, a project opens as a horizontal board whose authored or proposed lanes group the latest GitHub issues and pull requests, all in one row, with every task the overview returns. It scrolls both ways below the project heading, with both ends reachable on any screen width.

### Lanes

Writable lanes come first in configured order, then read-only lanes, then the unmatched lane (Unmapped). Unmapped and lanes with only closed items (Done) start folded into narrow rails with name and count; a rail opens into a lane, and the lane heading folds it back.

The lane heading shows the name, card count, and the labels (in GitHub colors) and item states that route items there, and stays in view while cards scroll. An empty lane is a dashed outline with `No tasks`. During a drag, the lane under the pointer gets a muted background; with the keyboard, Left and Right move the dragged card one lane.

Between two adjacent authored label-backed lanes, an arrow at the end of the left lane's heading points to the next lane and names the loops whose trigger currently matches one of its tasks, open run or not, with `paused` after paused ones. It's blue if one has a queued or running run on the lane's tasks, peach if all their open runs wait for approval, and unlabeled if no loop matches.

Only authored label-backed lanes accept moves, and only if another writable lane exists; proposed, state-only, and unmatched lanes are read-only. A board with proposed lanes explains how to enable moves: add lanes with labels on the project's **Settings** page.

### Task cards

A card joins explicitly linked issues and PRs. It shows:

- Each member's mark, the task's title on at most two lines, and up to three labels besides the lane's own, with a count of the rest.
- For an open run, or a failed run that still needs the operator: a dot in the state's color, or the animated usine mark while `Running`, then the loop, state, time, and agent. The time counts from the run's opening while `Waiting` or `Queued`, the current attempt's start while `Running`, and the failure once `Failed`; the tooltip gives the full timestamp and start point. Succeeded and canceled runs show only on the task page, in the drawer, and in **Run history**.
- Under that line: failures on items that are still open, with **Retry** if retryable or **Mark answered** or **Mark resolved** for a question or blocker; merge conflicts; run action and **Run again** progress, including that no run opened because the cycle budget is used up; and move progress.
- For a stalled task, the overview's reason (from `GET /api/desk`), after the loop if no run line shows it, and the one action that unblocks it, such as **Approve** or **Run again**.

Hover over a label to read its description, the extra label count to see the remaining labels, or a failure or stall note to read the full message. Clicking a card opens its task page. The card menu lists only actions that apply: each member on GitHub; **Open run** for the run shown; **Run history** if the task has other runs; **Approve** for a `Waiting` run; **Retry** for a `Failed` one on an open item; **Cancel run**, after confirmation, for an open run; **Run again** with the loop's name if the latest run succeeded or was canceled, which opens the new run's drawer even if the card changes lanes first; and **Move to** with the other writable lanes, absent if there are none and while a move is saving.

The menu button names the current issue or PR, whose labels a move changes. It shows on hover, on focus, and while the menu is open, and always on touch screens.

### Card moves

A moved card stays in its destination while the label write and GitHub refresh finish, showing saving, then saved and waiting for sync, with the old lane labels hidden. Other cards stay usable, and accepted moves persist across project switches. An unrelated label update doesn't undo a move; a newer lane or item state replaces it. Change notices refresh the affected board and reveal confirmation and approval prompts. A failed write shows its error and reloads the board.

## Tasks list

At `/projects/<project>/tasks`: the board's tasks with at least one run, finished ones included; other tasks appear only on the board and GitHub. With no runs at all, it shows `No runs yet`. A row opens the task page.

Columns:

- **Task**: the task's name.
- **Status**, then ` · ` and when the last run was last active, such as `Done · 28m ago`.
- **Runs**: the loops in first-run order, each with its last run's state mark, then the run count.
- **Pull request**: the task's other pull requests as marks.
- **Elapsed time** (the attempts' time, counting while one runs, such as `48 min`), **Tokens** (`1.2M`), and **Estimated cost** (priced dollars, `$20.55`): bare figures under their headers.

A muted `*` marks a figure lower than the real one: elapsed time while some attempts lack timing (`0s*`, reason in the tooltip), or cost while some usage is unpriced, such as a Claude session before its first result (reason at the top of the hover card). Hovering tokens or cost shows tokens per billing pool, summed over the runs.

The status is the first that applies:

1. `Running`, with the loop.
2. `Waiting for approval`.
3. The stall reason of a pending or queued run, as on the overview.
4. `Done`, after the current item's state icon, if the item is merged or closed and no run is open.
5. A stalled task's reason.
6. `Needs attention`, if a failed run or a suppression needs the operator.
7. The last run's outcome, such as `Failed`.

A stall reason includes its own time, such as `Canceled 3d ago, unchanged since`, and gets no second one.

Tasks in flight come first (running, waiting for approval, pending, queued, stalled), each by when its run opened, newest first. A stalled task is in flight while an open run, an agent's question or blocker, a used-up cycle budget, or an unresolved failure blocks one of its loops; its status names that stall. Other tasks follow by when their last run closed, newest first; a run canceled before any attempt counts from the cancel. This includes stalled tasks not blocked that way (last run closed on an unchanged item, item waiting for the next poll, loop paused, or failure resolved), which keep the stall reason as status.

The heading counts tasks without zeros, such as `2 in flight, 1 needs attention, 2 done`; a stalled task not in flight counts as needing attention only while a failed run or a suppression needs the operator. The line below totals the listed tasks, such as `197 runs, 12 h 8 min* elapsed, 127.5M tokens, $134.34* estimated`, omitting the cost if nothing is priced and showing a `*` only while a listed task's figure has one, with the reason in its tooltip.

Columns follow the table's width, not the window's; [`DESIGN.md`](DESIGN.md#layout) gives the breakpoints and column sizing. On a phone, the table never scrolls sideways.

## Task page

At `/projects/<project>/tasks/<number>?repository=<owner>/<name>`, where the number is the originating item's: the earliest issue, or else the earliest pull request. Any member's number opens the page under that address. An item outside the board's 500 newest shows `Task not found`.

The header has the task's name; below it, the task's other pull requests, the lane, labels besides the lane's own, and **Needs attention** if it applies. **Move to** is at the right while another writable lane exists and no move is saving.

A member who can maintain the project also sees **Merge** at the right for each open pull request of the task, labeled **Merge #N** when there are several. The button asks the operator API whether usine would merge at the head that the page shows. When usine refuses, the button is off and names the reason, such as pending or failed checks, a conflict, a running attempt, or a release pull request; the full sentence is its tooltip. **Merge** opens a confirmation that names the pull request, the merge method, and the head's short SHA, then merges at that head with that method. The confirmation keeps the title that it opened with. It closes when the head or the method changes while it is open, and the note beside the button says what changed until a later check answers something else. When usine would merge with another method than the confirmed one, the server refuses the merge and the page shows its sentence. The pull request shows as merged at once, and **History** lists each merge that members made through usine, with method, head, member, and time.

Sections:

- **Runs**: every run on the task's items, newest first: state, loop, item (if several), agent, attempts, attempt duration, open time, and the resulting pull request. Under the loop: a failed run's typed reason and message, who ran it again, and who approved it. Below 1280px, the other facts fold under the loop; below 640px, the state does too. A row opens its run page and shows **Approve** for a waiting run or **Retry** for a failed run that still needs the operator. The row menu has the other actions that apply, with **Cancel run** confirmed; **Edit and retry** and **Edit and run again** open the editor under the row.
- **Pull requests**: each one's mark and title, linked to GitHub, and any conflict with the base.
- **Comments and reviews**: what the runs' attempts posted, whatever their outcome, with item, run, and posting time (or attempt end, if recorded before posting times were), each linked to GitHub.

Empty sections say how they fill. The page refreshes every 2 seconds while a run can be canceled, every 15 seconds otherwise, and when the overview refreshes after a run action or move.

## Run drawer

A run opened from a card menu, **Needs attention**, **Run history**, or **Run again** on the task page shows in a drawer over the current screen:

- Above the title: the loop and agent.
- The task's name.
- Under it: the run's state and its pull request, which is the one the run opened, else the item if it's a pull request, unless it names the task.
- Once an attempt has started: the duration of all attempts, counting while one runs, and the newest attempt's worker, followed by its machine's provider ID while a provisioned worker holds one for it. Then `Loop paused` if the loop is paused.
- The actions for the run's state (see [Run actions](#run-actions)).
- An outcome paragraph: a succeeded run's result; a failed run's typed reason, message, and salvage; what a waiting or queued run waits for, such as the machine being created for its next attempt; or a running run's current activity and latest message.

Each item appears once. Names and states come from the task's board card. If the board doesn't show the task, the run's item names it, with its state from the newest poll if it's closed or merged, and the pull request has no state.

**Open run page**, or the expand icon beside **Close**, opens the run page; with view transitions and without reduced motion, the title and state animate from the drawer into the page.

### Run actions

The drawer and run page show only the actions that apply: a primary button, a secondary button, and **More actions** with the rest.

| Run | Primary | Secondary | More actions |
| --- | --- | --- | --- |
| Waiting for approval | **Approve** | | **Cancel run** |
| Pending, queued, or running | | **Cancel run** | |
| Failed with a question | **Mark answered** | **Edit and retry** | **Retry** |
| Failed with a blocker | **Mark resolved** | **Edit and retry** | **Retry** |
| Failed otherwise | **Retry** | **Edit and retry** | **Mark resolved** |
| Succeeded or canceled | | **Run again** | **Edit and run again** |

Once a question or blocker is marked answered or resolved, the run's actions are those of any other failure. If a failed run can't be retried, **Mark resolved** is the primary button. **Cancel run** asks for confirmation with **Confirm cancel** and **Keep running**.

## Run page

At `/projects/<project>/runs/<run>`: the whole run under the drawer's header and actions. The line under the title adds the tokens the sessions used, such as `159.6K tokens`; the total opens a breakdown per billing pool and per session under each attempt, priced by the harness or, for Codex, at OpenAI's API rates, with the Claude and ChatGPT plans as estimates.

**Run again**, on a succeeded or canceled run (or in the card menu for the task's latest run), opens a new run of its loop on the same item content with the run's task and agent; **Edit and run again**, under **More actions**, lets you change them first. The drawer or page then shows the new run, unless the operator opened another page or another run's drawer before the server answered. The new run's event says who ran it again, when, and from which run, linked by short id in the event document and on the task page. If the item's cycle budget is used up, no run opens and the actions say so. For **Edit and retry**, see [Intervening in a run](#intervening-in-a-run).

### Outline

The outline lists the task and the event with two-line previews, then each attempt with its outcome mark, start reason, start time, and duration, counting while it runs. Start reasons are the event, an operator retry, an edit and retry, a retry after an infrastructure failure, or a restart, marked if the restart reattached it.

While a provisioned worker creates the machine for a queued run's next attempt, the outline ends with **Creating machine**: the provider, the machine's ID once the provider assigns one, the attempt number, and the start time and age. The header's state reads `Queued, creating a Hetzner machine`.

An approved run of a gated loop adds a line to the event entry and the event in the reader, such as “Approved by octocat · 15 Oct 19:30 · from the UI”, or “from GitHub” for a 👍 on the ask. It omits the name if `usine.yaml` sets no `operator`, and shows only “Approved” and the time for runs approved before usine recorded approvers.

The attempt being read expands to its sessions (parent and children, with live status, hold state, and working time), then its checkpoints in order. Consecutive messages of one session fold into one entry, such as “developer, 14 messages”, listing each message by its first sentence, cut to a clause or whole words. Blockers, questions, operator messages, worker and provider notices, and the outcome are separate entries named by speaker; a blocker or the final failure is red, and a warning yellow.

Scrolling the reader expands the attempt in view and marks the checkpoint at the reading line. Selecting the task or event shows it in the reader (the event with **Raw details** for its payload); selecting an attempt, session, or checkpoint scrolls to it. Below 1024px, the outline is a disclosure above the reader, and a finished run opens at its outcome's time line.

Under the outline, a red count with previous and next controls steps through loaded errors: failed attempts' outcomes, blockers, questions, operator input a session refused, and open connectivity warnings. A quieter count, such as “12 recovered”, steps through tool calls that failed while the agent continued, expanding the fold and call.

**Resume details**, beside a Claude or Codex child, shows its saved session id, worktree, and **Resume this session**, a command to paste in your terminal:

- For a local worker, it changes into the worktree and resumes the session.
- For an SSH worker, it runs that over `ssh -t` to the worker's `destination`, with `-p` if `usine.yaml` sets `port`, quoted again for the remote shell; the worktree line names the worker.
- For a provisioned worker, which has no `destination`, it uses the local form to run on the attempt's machine and says that the machine is deleted with the attempt; the worktree line names the worker.
- For a worker no longer in **Instance > Workers**, it uses the local form and says so.
- For a Codex child using a local login with a recorded custom home, it sets `CODEX_HOME` to that directory before `codex resume`.

**Resume details** is hidden for Codex children with a recorded external credential, including the gateway's ChatGPT login, because the operator's shell lacks that credential. This uses the child's recorded credential kind, even if the worker configuration has changed.

**Copy command** copies the wrapped command as one line. Resuming needs the attempt's harness login and its worktree, which attempt cleanup removes. For a child whose model requests used the gateway's credential, the line under the command reads `The gateway credential isn't available from your shell` instead of naming the login. On a provisioned worker, where such a child used the gateway's credential or the provisioner's API key, a second line under the machine note reads `The gateway credential or API key isn't available from your shell`. Older transcripts and Pi children say no harness session was saved.

### Reader

Each attempt is one document. Its first line names the worker, the parent model of an attempt that an earlier version started with a Pi parent session, each child's harness, model, and effort, the account rate-window readings, and whether the operator intervened. Messages from the parent, children, and operator follow at a 72-character measure, with time and speaker in a narrow column.

Operator messages show their latest delivery receipt once. A parent steer shows **Forwarded to child** while routed to a child, **Delivered to parent** when the parent reads it, or **Not acted on** if withdrawn or unread when the session ends. A queued note identifies which session still needs to read it. Forwarded receipts update the child's supervision state.

Calls between two messages fold into one line that says what ran, such as “Ran 5 commands · 25s” or “Edited conversation.tsx · ran tests.”, counting failed and running calls. File summaries count distinct paths and add parent directories to tell apart same-named files. Recognized test and build commands say what ran; results are in the tool details. Long or varied folds use compact counts, and loading earlier inputs fills in missing details.

An expanded fold shows each call as one row, start and finish together, naming the command, file, search, or delegated task. Commands show terminal output, reads show source, and edits show a patch or before-and-after text, each in a copyable panel; other tools show labeled parameters and readable results. **Raw details** has the complete input and output.

A label change, comment, or review the agent made on the run's item is a line under the fold of the calls that made it: “Removed agent-in-progress, added ready-for-review”, with labels in GitHub colors, or “Commented on” or “Reviewed” and the item's mark, linked to the comment or review. They come from the item's GitHub timeline (the App's changes during that attempt), not from commands, so a command that changed nothing adds no line. The run page reads them on open, when an attempt starts or ends, and every 30 seconds while one runs; if GitHub can't be read, a notice at the top says so.

Your board moves during an attempt go through the same App, but usine records each move before sending it, so the reader shows it as yours, like a timed operator note: “You moved it from Review to Findings on the Board”. Moves from before usine recorded them show as the agent's label change.

A delegation shows the task the parent gave. The attempt ends with its outcome: the failure note with its typed reason (including executor defects that need an explicit retry) and the salvage line, or the result. The parent's copy of a child's message, a final message the outcome repeats, a comment it links, and a label change it states in the same words, such as “removed `agent-in-progress`”, appear only in the outcome.

A live attempt shows its current activity under the last message, and the reader follows new activity until you scroll away; **Jump to latest**, in its own band at the bottom, resumes following. An attempt with unloaded history offers **Load earlier**, which keeps the reading position.

## Project and instance pages

The stored configuration is in full-panel pages, grouped by scope. A project has **Loops**, **Access**, **History**, and **Settings** under `/projects/<project>/`. The instance has **Agents**, **Workers**, **Plugins**, **Access**, **History**, and **Settings** under `/configuration/`, and **Members** at `/members`. List rows open detail pages with the file's long parts beside a rail of short facts (rail first on phones).

- **Loop**: trigger and selector as written, the agent with its brain, the selected repositories, approval, cycle limit, permissions, step, and the prompt as Markdown with each `{{ }}` expression outlined. The database-backed **Pause** or **Resume** control is in the heading and on each list row.
- **Agent**: the persona, the brain, the loops that use the agent, and the models it ran with on merged tasks. For an instance admin, the form has the harness, model, effort, and persona, and the page lists only the loops and the models under it. When no connected worker offers the agent's model, the server's sentence is in an alert above the form and in the tooltip of a mark beside the model on the list row.
- **Worker**: connection and gateway settings (never the admin token), slots in use, and the last preflight of its own prerequisites and of each harness. The **Workers** list places a provisioned worker by its machines, such as `hetzner cx33 in nbg1, one machine per attempt`, and adds the failure and next try while machine creation is paused.
  - For a provisioned worker: the provisioner settings (provider; server type, location, image, network, firewall, SSH key, SSH user, and labels for Hetzner, or size for Boat) and the names of the variables with the provider token and the Anthropic API key, never their values. **Machines** lists each machine in flight, oldest first, with the provider ID, state (`Creating`, `Ready`, or `Deleting`), age, and the run it serves, which opens its drawer, or the attempt for a machine found after a restart. Above them, the last failed creation shows the reason, the provider's message, the failures in a row, and the next try. Harness checks run on the first machine of each day, so each harness reads `Deferred` until that check passes or fails.
- **Plugin**: for an instance admin, the trust sentence and the following, from `GET /api/configuration/plugins`:
  - How the server loaded the plugin: its package, version, contract level, adapter, and status (`Running`, `Stopped`, `Refused`, or `Failed`, with the reason).
  - A settings form that renders the text, number, boolean, and choice settings of the served JSON Schema, and saves them as the plugin's `plugin` entity. It keeps the entry's other keys, and lists the settings that it doesn't render with their schema's title and description. A setting that the entry doesn't set shows its schema's `default`. **Edit** opens the entry as text for the other settings. A plugin with no entry gets one at its first save, and **Add entry** opens a new entry as text from the `plugin` template. `pluginEntryQuery` reads an entry that doesn't exist as `null` at the head revision, so the reads that follow a refused save keep the form and its problems.
  - Each secret with its variable and whether the variable is set, never its value.
  - The egress hosts, the webhook, and the server's sentence for each `uses` and `factoryEvents` entry, such as **Uses this instance's GitHub identity.**
  - Its streams, and its operations with the right each needs under the server's sentence about agents' tokens.
  - The last preflight with its findings, and **Run preflight**, which calls `POST /api/plugins/:name/preflight`.
- **Repository**: its project, its tags, the labels usine creates there, and the loops that select it. For an instance admin, the form has the tags, and the rail under it omits them.
- **Settings**: `settings`, `operator`, and `tracing`, with what each value does. `settings.ci_poll_interval` sets how often usine checks the CI of pull requests that wait for it. The GitHub section shows the last self-write or webhook hint that the GitHub plugin received since startup; polling runs independently of hint activity. The GitHub plugin's settings, not this page, set how often GitHub is polled (`plugins.github.poll_interval`) and the webhooks mode (`plugins.github.webhooks`); the form points to **Instance > Plugins > github**.

A project's **Access** page, at `/projects/<project>/access`, lists the project's role bindings, for instance admins only, and its standing grants. A binding opens at `/projects/<project>/access/<binding>`, as the form of its member, scope, and role. **Instance > Settings > Access**, at `/configuration/access`, lists the role bindings whose scope is the instance, which grant the admin role, and **Allowed calls**, the calls that supervisor turns ran. A standing grant always has a project, so grants appear only on project **Access** pages.

A project's **Settings** page, at `/projects/<project>/settings`, opens as a form for a member who can maintain the project: the name, the repositories, and the lanes, filled with the stored values. **Save** and **Discard changes** are disabled until a field changes. Below the form, the page lists the project's repositories with their tags, lanes, labels, and loops. A member who can't maintain the project reads the name and ID, the repositories, and the lanes instead. A repository opens at `/projects/<project>/settings/repositories/<owner>/<name>`.

A repository is registered in one place. In **Instance > Settings**, the section **Repositories without a project** has **New repository** for instance admins; after registering a repository there, add it to a project on the project's **Settings** page. Members who aren't admins see the section only while it lists a repository. An unassigned repository opens at `/configuration/settings/repositories/<owner>/<name>`.

A project's **History** page, at `/projects/<project>/history`, lists the revisions that changed the project, its loops, its repositories, or its role bindings. The server filters revisions by one entity only, so the page filters the loaded revisions in the browser. **Older revisions** loads the next 50 revisions of the instance, and a line beside it says how many revisions are loaded. The filter control offers only this project's entities. A deleted role binding isn't attributed to a project.

Labels have no page of their own: declare a project's labels in the Flow view of its **Loops** page, and a label in **History** links to the project's history, filtered to that label. The `/configuration/labels`, `/configuration/loops`, `/configuration/projects`, `/configuration/repositories`, `/configuration/bindings`, and `/configuration/grants` routes are removed, without redirects.

Breadcrumbs read `<project name> › Loops › <loop>` on project pages and `Instance › Agents › <agent>` on instance pages.

A loop or agent file that didn't load comes first in its list; its page shows the parse stage, the message, and how to recover.

Agent forms offer server-supported harnesses, effort suggestions from the server, model suggestions from agents using the selected harness, and a Markdown persona preview. The effort and model fields are a `SuggestedInput` (`components/configuration/suggested-input.tsx`), a text input with a suggestion list that accepts any value. Worker forms show the fields for each kind, environment variable names for secrets, restart requirements, and preflight-derived container limits when unset. Settings fields describe each value. The repository picker lists unregistered installation repositories; the project lane manager uses live GitHub labels and supports adding, removing, renaming, and ordering lanes with drag handles, keyboard controls, and move buttons.

Loops, workers, and labels open a form with **Edit**. Agent, repository, and role binding pages, a project's **Settings** page, and **Instance > Settings** show the form at once, with no **Edit** button and no read-only view of the form's values for a member who can edit (`direct` on `ConfigurationPage` and `EntityEditor`). There, **Save** needs a change, **Discard changes** restores the stored values, and the page's other sections follow the form: an agent's loops and models, a repository's project, loops, and labels, and on **Instance > Settings** the supervisor's state and the GitHub plugin's last hint under **Status**, **Repositories without a project**, provider connections, and upgrades. An agent file that didn't load shows its error above the form (`notice`). A member who can't edit reads the same values and gets no form. The form at `/projects/new` has no heading of its own, because the page title is **New project**. **Edit as text** switches to the export-format editor with line numbers; switching back preserves valid edits. Both modes accept an optional revision message. Labels open the text editor. **Save** uses the revision loaded when editing began. Validation errors list every field path below the editor. A concurrent change shows the newer text as a diff; **Reload text** retains the unsaved draft in a separate copyable field. Restart and worker preflight refusals display the server's reason.

**New** on each list starts from a template. New loops start paused. **Delete** confirms the entity name and the loops or projects that reference it before sending the request. Deleting a label removes its declaration, not the label on GitHub.

**History** lists revisions newest first, with the actor, time, and message. Revision buttons align with the content column. Select a revision for an export-format unified diff that starts with the `---` and `+++` file headers. **Revert** accepts an optional message and restores all entities changed by that revision; later changes can prevent it. The section-level history links to every changed entity, including deleted ones. **Older revisions** loads the next page.

Committed revisions apply live. There is no reload control. **Pause** and **Resume** are absent in setup mode. After installation and sign-in, the final setup action activates saved GitHub App credentials in the same process and waits for runtime readiness before navigating.

## Intervening in a run

A live attempt has a composer at the bottom of the reader for the parent, or for a child selected in the outline. In this composer and in Conversations, Enter sends the message and Shift+Enter inserts a new line. **Pause session** waits for the next tool boundary; sending a message resumes. **Cancel run** asks for confirmation, then stops the whole attempt.

Each operator message receives a UUID when sent, so identical messages have separate delivery receipts.

Messaging a child places a hold: the child can answer and take more turns in the same conversation while the parent waits for its result. **Release child** lets the result return once the child is idle. Each child has its own hold, a paused parent doesn't block messaging its children, and held children stay reachable even if their last activity isn't in the loaded transcript page. Holds pause the attempt's elapsed-time budget, but reported tokens still count toward `settings.max_attempt_tokens` if set. A failed or canceled attempt shows the salvage branch with its unfinished work, or the retained worktree path if the push failed.

**Retry** reuses the saved agent definition. Retry controls describe the saved harness and model; the drawer and run page show them beside the actions, with a notice if the loaded definition differs.

Failed runs offer **Edit and retry**, with a task editor and a roster agent picker. Saving takes the current loaded definition of the selected agent, even if the task and name stay the same. The new task and agent apply to later attempts, including automatic infrastructure retries. Each attempt shows the task and agent it used and whether the operator intervened. Transcript messages and delivery receipts name the configured operator; the triggering event is unchanged.

## Returning to a conversation

The reader saves each run's expanded folds and tools and its reading place in this browser. Reopening or refreshing the run page, or reselecting the attempt after viewing the task or event, returns to the same row and position; a reader left at the latest activity keeps following. Wheel, touch, keyboard scrolling, and outline navigation override a pending restore.

Wheel, touch, and scroll keys change whether the reader follows new activity only when they move the conversation vertically. Scrolling within a tool output, scrolling a code block horizontally, and input that moves nothing preserve the reader's following state. Use **Jump to latest** to resume a paused reader without scrolling.

To recover a saved row, the run page loads up to 20 earlier pages. If the row is unavailable, a request fails, or the limit is reached, a notice says the reader shows the nearest activity, and **Load earlier** stays available. Restoring a place, fallback included, keeps unread activity unread. The update count includes, once, each loaded row changed since the last acknowledged tail, such as a tool result that arrives after its start was read; earlier pages can reveal more. **Jump to latest**, or scrolling to the latest activity, acknowledges them; error and outline navigation don't.

Bookmarks expire after 30 days. Each browser origin keeps up to 20 runs, the 200 most recent disclosure choices per run, and at most 512,000 characters of bookmark data: identities, preferences, a row-relative position, and the acknowledged transcript sequence, but no transcript text or tool payloads. If browser storage is disabled or full, the conversation still works, but can't restore a saved place.

## Supervisor conversations

**Needs attention** lists each supervisor permission request that the member can answer. **Open conversation** links to the thread where the member can review the call and allow or deny it.

The supervisor inbox lists the conversations a member can read, by latest activity, beside the open conversation. The conversation icon in the page header opens it in a sheet over the current page and shows the member's unread count, with no badge at zero. **Conversations** in the sidebar opens it as a full page at `/conversations`. The root search parameter `conversation` holds the open conversation's ID, `new` for the form that starts one, or `inbox` for the list with nothing open, so a reload or a link reopens it. The sheet is 896px wide from 1024px; when the inbox has 768px or more of its own width it shows the list and the open conversation side by side, and narrower it shows one of them with a back control.

Each row shows the title, the scope, who started the conversation, the time since its last activity, one line of its last message, and the last turn's state while it is queued, waiting for a computer, running, or failed. An unread row has a dot and a bold title. A conversation is unread for a member when someone else posted, the supervisor answered, or a turn failed after the member's read marker. Opening a conversation marks it read through its last message, and so does a new message or a failed turn while it is open and the page is visible; the list updates at once and the header refreshes the count when the server saves the marker. The header reads `GET /api/conversations/unread` without loading the list. Marking read sends no change notice, so each tab refreshes the count and any open list when it becomes visible or its window regains focus. While the change stream is connected, an idle inbox makes no periodic requests. A conversation change fetches events after the last cached sequence.

A row's menu, opened with a secondary press or its three-dot button, has **Open**, **Copy link**, and **Archive**, or **Unarchive** for an archived conversation. While the menu is open, the letter beside an entry selects it. **Copy link** copies the address of `/` with the conversation's `conversation` parameter. The button before the three dots archives or unarchives in one press. A credential without a member gets **Open** and **Copy link** only. `RowMenuEntries` in `src/components/conversations/inbox/menu.tsx` defines the entries of both menus. The list leaves archived conversations out until **Archived** is on. The filter button before **New conversation** also has **Unread**, one choice of scope, and, while a filter is on, **Clear filters**. `ConversationFilterProvider` holds the filters for the page's lifetime, and `filteredRows` in `src/lib/conversations/filter.ts` applies them to the list the query returned. Under **Unread**, a conversation that the member reads stays listed until the filters change. The open conversation stays open when the filters leave it out of the list. Archiving changes the list and the unread count at once: `src/hooks/use-conversations.ts` applies the archive requests that wait for an answer to whatever the queries hold, so a read that answers in the meantime changes nothing on screen, and a refused request restores both. The requests go out one at a time, in the order the member made them.

The conversation header shows cumulative tokens and cost from the latest turn with a usage report. **Last turn** shows the difference from the preceding report, or the full amount for the first report. The popover shows exact token counts and the harness's breakdown when available. The UI omits unreported costs.

The composer's **Context** gauge uses the same report. It shows the latest request's share of the full model window, with exact token counts in the tooltip. The gauge stays hidden when the report omits `context`.

In the list, the arrow keys or J and K move between rows, and Enter opens one. Escape goes back from a conversation to the list, then closes the sheet. When the sheet opens, focus moves to the prompt input, else to the open row, else to the first row. Opening a row while the list and the conversation share one column moves focus to the back control, and going back focuses the row again.

The thread and the prompt input use the AI Elements Chat components: Message Scroller, Message, Bubble, and Input Group. A new conversation takes a scope, the instance or a project the member can operate on (the current page's project first), and a first message. Each turn shows the member's message, the turn's texts in order, and the answer as Markdown. Reasoning and tool calls between two texts or permission requests share the run reader's expandable summary. Opening it shows the reasoning and calls in order, with results paired by call ID. The summary and the running call identify usine operations by name and subject, such as a task number or lane. The summary has a 44 px minimum height on phones and coarse pointers. While a turn runs, its status shows the last nonempty line of reasoning, and a line under the summary shows the running call and its subject. A turn queued behind a running one says so. Failed turns show their reason, and canceled turns name who canceled them. A turn's `notice`, such as the one that the supervisor started a new session, shows as a `Marker` line above the turn. **New conversation** shows only when the supervisor is ready and the member can operate on a scope.

The prompt input sends on Enter and adds a line on Shift+Enter. While a turn runs and the message box is empty, its button is **Stop**, which cancels the running turn; with text in the box, the button is **Send**, and Enter always sends. A message sent during a turn queues after it. A queued turn has **Cancel turn** on its own row, which asks for **Confirm cancel** before it cancels. Only members with operate access can stop or cancel a turn. A posted message shows at once as pending; if the server refuses it, the message is removed, the draft comes back, and the error shows above the input. A refused stop or cancel also shows above the input. Members without operate access, signed-out sessions, and an instance whose supervisor isn't set up (the inbox shows the reason) get no prompt input.

When the member has a computer, **Runs on** under the prompt input holds where the conversation runs: the instance, or one of the member's computers with an agent, a model, and an effort. `src/components/conversations/runs-on.tsx` renders it, and `src/lib/conversations/computers.ts` returns what it shows for each place and what a waiting or failed turn says. The server decides whether a computer and its agents can run a message, and sends `available` and `line` for each. A conversation keeps its place until its member chooses another one. If the instance can't run a conversation's next message, the composer asks for a place and sends nothing until then. The run drawer's message box uses the same first place as a new conversation. Its sentences come from `@usine/api/computer/sentences`, which the desktop app shows too. A turn that waits for a computer has **Run on the instance** and **Cancel**. The member's own last turn has **Try again** when it lost its computer or reached a usage limit. `/configuration/supervisor` renames and removes the member's computers.

The content security policy limits image sources to the UI origin, data URLs, `https://github.com`, and `https://avatars.githubusercontent.com`. Markdown across the app, conversations and run transcripts included, shows an image as a link to its URL, so the browser loads nothing until a click. A path that a route of the app matches, or a URL on the app's origin, opens that page in the same tab; other relative paths and unknown pages show as text. Other links become links only for `http`, `https`, and `mailto` URLs, and open in a new tab. Raw HTML shows as text.

In a conversation, a run transcript, and a run's agent question, Markdown links what usine knows. It reads three shared queries, the project's full view, the desk, and the configuration, with one request each however many references the text has; a page that already shows them, such as the Tasks list, reuses their data. A task on the project's board, written `#<number>` or `<owner>/<name>#<number>`, is a chip with the `ItemMark` and title of the item that the text names, and the task's Tasks list status, linked to its task page; a number that no card has links to GitHub. A run on the board, written as its ID, is its `StatusBadge` with the loop, linked to its run page; another run ID, such as an older closed run's, links to its run page in the project. In a code span, a loop, agent, or worker name links to its configuration page, a repository label is its `LabelBadge`, and `<owner>/<name>/<path>:<line>` under the source that a supervisor turn read links to that line on GitHub at the turn's commit. Chips follow their queries, so a task that closes or changes status updates in place, and they stay one line of the surrounding text tall. `remarkReferences` records where each reference is written: a chip in a sentence cuts its title at 160px, a chip in a heading keeps its title whole while it fits, and a chip in a table cell shows only the item mark and the status mark, with the title and status words in its tooltip. A table narrower than 448px keeps each cell on one line and scrolls sideways. References in code blocks and link text, tasks in a project the member can't read, and paths outside the turn's source stay text.

An open conversation reads new events after the last one it holds. A `conversation` change notice refetches that conversation, its events, and the list; nothing polls.

## Commands and refresh status

The **Overview** sidebar entry shows the number of running runs beside the Needs attention count. Both counts update from the overview query.

Press **⌘K** or **Ctrl+K**, or select **Open commands** in the page header, to open the command palette. Search for a project's **Board**, **Tasks**, **Loops**, **Access**, **History**, or **Settings**, an instance page listed as `Instance · <page>`, a task's issue or pull request number, or a run ID. Searching an item number also lists its runs. Use the arrow keys and Enter to select a result; Escape closes the palette and restores focus.

**On this page** lists available run actions, task moves, lane folds, session controls, and configuration controls. Actions use the page's pending states, form validation, and confirmation steps. Changing pages removes its actions.

Polling pages show **Last updated** in the heading, using the newest successful refresh among queries that are still polling. A muted warning identifies reads that have failed continuously for more than a minute. Successful reads clear their warnings; inactive queries and reads that have stopped polling do not affect the heading.

## Browser tests

Vitest omits the development server's `/api` proxy and returns 404 for unstubbed API requests. Stub API calls with Playwright routes so a test can run independently of a local usine instance.

Install the pinned Chromium once with `pnpm --filter @usine/web exec playwright install chromium`, then run `pnpm --filter @usine/web test`. Unit tests run in Node, and interaction tests in Chromium with the real MessageScroller, Base UI disclosures, sidebar, and layout. Board move tests replay stale refreshes, failures, concurrent card moves, and navigation during a request through the real HTTP client with controlled responses. CI installs Chromium and its OS dependencies first.

To run the reader browser tests alone:

```sh
pnpm --filter @usine/web exec vitest run src/components/runs/transcript/conversation.browser.test.tsx
```

To run the wheel-resume test 100 consecutive times:

```sh
pnpm --filter @usine/web exec vitest run --project browser src/components/runs/transcript/conversation.browser.test.tsx -t 'resumes following when a wheel turn' --repeats 99
```

The wheel-resume test hovers the tool output before positioning the reader because Playwright can scroll the conversation to reveal the wheel target. It waits for the reader to be 100 pixels above the latest row and the nested output to be at its end before sending the wheel input, then checks that the reader resumes following new activity.

The delayed-scroll regression delivers viewport movement several animation frames after wheel input. It checks that following resumes after that movement. Cancellation tests check that another interaction or transcript update prevents an earlier input from resuming following.

To run the task list browser tests alone:

```sh
pnpm --filter @usine/web exec vitest run src/features/tasks/list.page.browser.test.tsx
```

The task list tests serve a failed avatar response and wait for the repository's fallback letter before checking sidebar navigation. Sidebar links use role locators because the fallback changes the sidebar's text.

The plugin settings test serves the same configuration and plugin entry before and after a refused save. A different revision resets the form and clears the error. The test checks that the Settings section shows the server's message and keeps the edited organization. The Add entry test checks that the web editor opens the full YAML when the server also supports plugin form drafts.

The checkpoint navigation test waits for startup scrolling to finish, then allows up to five seconds for navigation frames to position the selected row. It checks both offset bounds on the same measurement before adding new activity and checking that the reading position stays unchanged.

If the machine has its own Chromium, such as a worker built by [`infra/hetzner/cloud-init.yaml`](../../infra/hetzner/cloud-init.yaml), set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its path instead. `vitest.config.ts` passes it to Playwright as `executablePath`, and `turbo.json` lists it in the `test` task's `env`, so `pnpm test` from the repository root sees it.

The tests use up to about 4.7 GiB of memory, roughly half in Vitest's process and most of the rest in Chromium. The root `pnpm check`, `pnpm build`, and `pnpm test` commands serialize Turborepo tasks to keep concurrent TypeScript checks and builds within the same container limit. Give an attempt container that runs them at least 6 GiB (`memory_mib: 6144`), and run one such attempt at a time on a machine with 7.7 GiB, such as a Hetzner cx33 or cpx32. Two runs at once on that machine make it swap even when each container's limit allows them: browser tests time out, and the kernel kills processes for memory. The run page totals the processes the kernel killed for memory across an attempt's containers and separately gives the memory limit of the last container with recorded kills.

Attempt outcomes list available kernel task names and host PIDs for processes killed for memory, plus a count of kills whose process details are unavailable. The First time right block also shows memory kills, affected attempts, and attempts with repeated kills across the completed tasks in the selected statistics window, and hides the line when there are none. A worker's page lists its last machine preflight's findings, such as a kernel log that the SSH user can't read.

## Stack

React, TypeScript, TanStack Query, TanStack Router, Tailwind CSS, shadcn components on Base UI with Phosphor icons, GitHub Octicons for issue and pull request marks, and shadcn/typeset over Streamdown for prose. The visual system is dark-only on Catppuccin Mocha; [`DESIGN.md`](DESIGN.md) defines its colors, type, and components.

## Role bindings

A project's **Access** page and **Instance > Settings > Access** create and edit named bindings through a form. A binding created on a project's **Access** page starts with that project as its scope, and **Instance > Settings > Access** lists the bindings whose scope is the instance. Select a member by GitHub login and choose instance scope for admin access, or a configured project for viewer, operator, or maintainer access. Changing scope updates the available roles. **Edit as text** switches to the export format for the same draft.

**Members** links each binding to its editor and offers **Add binding** with that member preselected. Imported bindings for unenrolled members show **Member not enrolled** and preserve the stored identity until a member is selected. Saving and deleting bindings uses configuration revisions with the acting member recorded in history.

## How to add UI

React Compiler runs in Vite for development, browser tests, and production. `react-compiler.test.ts` compiles every source file, including registry components, and rejects unexpected skips and stale named exclusions. The build and coverage test share `react-compiler.ts` options.

- **Let the compiler memoize.** Write plain expressions and functions instead of `useMemo`, `useCallback`, or `memo`. `usine/no-manual-memo` enforces this. The two `useVirtualizer()` components are excluded for `IncompatibleLibrary`; any manual memoization they need must carry a disable comment with that reason.
- **Explain every effect.** Each `useEffect` and `useLayoutEffect` needs an `oxlint-disable-next-line usine/no-unreasoned-effect -- ...` comment naming the external system it synchronizes with, such as a DOM event, server subscription, or browser timer. Derive values during render and handle user actions in handlers. Subscribe to external snapshots with `useSyncExternalStore`.

`usine/require-react-disable-reason` requires explicit rule names and nonempty reasons in next-line exclusions for both rules. The compiler coverage test independently checks source comments with the same parser, honoring `.oxlintrc.json` ignore patterns. It rejects blanket directives and attempts to disable the guard itself, including directives that can suppress lint diagnostics.

The registry is the component library, and the theme is the only place for colors and type.

- **Use a registry component first.** Everything under `src/components/ui/` came from `pnpm dlx shadcn@latest add <name>` (run inside `apps/web`; `components.json` has the preset). Compose those primitives (`Item`, `Card`, `Badge`, `Sheet`, `Message`, `Collapsible`, `Empty`, …) in screen files. The full set is installed: check it before writing a new element.
- **Primitives own their look.** A `components/ui` export owns its typography, colors, borders, padding, and interaction states. Pick its `variant` or `size`; keep call-site `className` values to layout (width, flex, margin, position, responsive visibility). When a generic treatment needs another option, add it to the primitive. Put a feature-specific treatment in that feature's component, or a shared composition under `src/components/`. `shadcn/no-restyle` enforces this rule, including classes forwarded through wrappers.
- **Use `Button` for button controls.** Raw `<button>` elements are reserved for another design role, such as a row, tab, or resize handle. Triggers render a styled control with `render={<Button … />}`. The unstyled `Collapsible` root and `CollapsibleContent` have layout contracts because neither has a styled counterpart; their callers supply spacing, disclosure motion, and an optional content rail.
- **Reveal contextual actions with `Button visibility="contextual"`.** Put `group/actions` on the action's container. The button stays visible on touch devices and while the container is hovered or focused, or its menu is open.
- **Choose table treatments explicitly.** `TableCell` and `FillCell` accept `variant="mono"` for identifiers, `numeric` for monospace figures, `total` for figures on a 20px line, and `count` for tabular figures in the surrounding font. Use `size="roomy"` for 12px vertical padding, `tone="muted"` for secondary facts, and `truncate` for ellipsis. `TableRow` uses `static` for rows without hover, `plain` to also suppress the expanded background, and `interactive` for rows with a primary link. Use `OpeningRow` for those rows and give the primary link `data-row-link` and `rowLinkClass`. Clicks on the rest of the row activate that link while tooltips, buttons, and secondary links stay independent.
- **Extend with tokens, not hex.** Colors, fonts, and radii are CSS variables in `src/index.css`, exposed to Tailwind through the `@theme inline` block. A new semantic color is a token pair there (`:root` and `.dark`) plus one `--color-*` line; screens then use utilities such as `text-run-active`. Never write a literal color in a component. A vendor's mark is the exception: its colours come from the mark data that the API serves, not from tokens.
- **Render issues and pull requests with `src/components/item/`.** `ItemMark` is the only place that picks an item's icon, colour, and state words; `ItemHeading` puts a mark inline in a title; `PullRequestMarks` lists pull requests; `identity.ts` finds the item that names a task. Never print an item number another way.
- **Render a repository that names a page or a navigation entry with `RepositoryMark`** (`src/components/repository-mark.tsx`) before its name: the owner's GitHub avatar, or the name's first letter while the image loads or if it fails.
- **Render a harness with `HarnessName`** (`src/components/harness-name.tsx`): its mark, if it has one, then its label, as inline text whose mark is centred on the line. `BrainLine` adds the model and effort. Where only text fits, such as a tooltip or an accessible name, use the label from `useHarnessLabel`, never the ID. Draw any other vendor mark, such as a provider's, with `BrandMarkIcon` (`src/components/brand-mark.tsx`). Marks come only from data: no file in `apps/web` picks a mark by harness or provider, or contains mark data.
- **Never hand-roll a parallel component.** No `styles.css`, no ad-hoc button or badge classes. A composition shared by several screens (for example `src/components/status-badge.tsx`) wraps a registry primitive in `src/components/`, next to `ui/`, keeping vendored and composed components apart.
- **Edit registry files in place** to fix type or a11y issues. Import aliases follow the app's conventions. `knip` treats registry components as entry files, so unused components aren't reported.
- **Use Trace for tool calls.** Run transcripts and supervisor conversations share `ToolGroup` and `ToolRow`, built from the [shadcn Trace registry component](https://ui.shadcn.com/docs/components/base/trace) in `src/components/ui/trace.tsx`. The trigger wraps long summaries and shows the full subject when expanded. `src/components/ai-elements/` adapts the upstream CodeBlock and Terminal components to Base UI, Phosphor icons, and the app's tokens (its README records provenance and changes). Fill these panels with readable tool content; complete transport payloads go under **Raw details**. shadcn MessageScroller handles conversation scrolling; every direct content row has a stable `MessageScrollerItem` identity.
- **Render Markdown with `Markdown`.** `src/components/markdown.tsx` renders agent and operator prose with Streamdown in a `typeset typeset-chat` container. The latest text in a live turn or attempt uses streaming mode. Completed messages and documents use static mode. Keep image and link handling in this component and leave raw HTML as text. Inside `ReferenceScopeContext` (`src/components/references/scope.tsx`), it links the tasks, runs, source lines, and names that the text writes; wrap usine text about one repository in `RepositoryReferences`. `src/typeset.css` is the unmodified download from https://ui.shadcn.com/typeset.css; the `.typeset-chat` preset in `src/index.css` sets its options. Source and patches use CodeBlock, command output Terminal.
- **Draw a display block with `src/components/display/`.** A block of `@usine/core/display` is drawn from its fields alone, with no code for its kind: `NoticeBlock` (the one icon and colour of each severity in `severity-icon.tsx`, the title as plain text, the sentence through `Markdown`, and the buttons), `ActionButton` for an `OpenAction` or an `OperationAction`, `NoticeActions` for a notice's buttons, `FieldList` with one control per `FieldInput` kind, and `EntryLine`. An `OperationAction` is disabled with its `can` reason's sentence when it is refused, asks first when `confirm` is set, and is disabled from the click until the views are read again after the answer; it calls the function of `useCallOperation` (`src/hooks/use-call-operation.ts`), which posts the block's `parameters` and `repository` to `POST /api/operations/:operation`, shows the outcome's sentence in a toast, and rejects with the refusal's sentence, which the button shows beside it. After an outcome, it drops the Needs attention entries of the run that the parameters name in `runId` and reads every view again, without waiting for the change notices of the operation's effects. A call whose parameters name a run is that run's pending action (`usePendingRunAction` in `src/hooks/runs/actions.ts`), so every button and menu entry that acts on the run is disabled until it ends.
- **Draw the buttons that the server picks from their blocks.** Each need's notice carries the buttons of the core's operations (Approve, Apply CI labels, one Pick per outcome, Retry, Reset cycle budget, Discard leftovers, Check GitHub access again), and each stalled item its `action`, the one button that unblocks it. The components in `src/components/needs-you/` keep their layout for the kinds they know and draw these buttons with `NoticeActions` or `ActionButton`; `src/components/stall/action.tsx` draws the stalled item's `action`. Neither calls a typed endpoint for them, and a refused button is disabled with its reason instead of hidden. The run page and drawer keep their own buttons, which read the run's `can` and call the typed endpoints.
- **Draw a kind that the contract doesn't know from its common fields.** A need, a run state, or a change of a kind that a later server adds decodes to `Unknown` (see [Open kinds](../docs/src/content/docs/reference/operator-api.mdx#open-kinds)). The web groups an unknown need under **Other** and draws it from its notice, with its buttons and its dismissal; shows an unknown run state's `label` sentence where it shows a state, counts the run as open until its `closedAt` is set, and offers only the actions of the run's `can` that it knows; reads every view again on an unknown change, as on a reset; and shows an unlisted harness by its name.
- **Screens are file routes** in `src/routes/`. Define the route component above `Route`, or import a larger screen from `features/<feature>/<name>.page.tsx`. Use `.page.tsx` only for screens. Feature folders use the route group's name: `overview` for `/`, `projects`, `tasks`, `runs`, and `configuration`. The Vite plugin regenerates the committed `src/route-tree.gen.ts`. The run drawer uses the root search parameter (`?run=`), so it overlays any screen; parse search parameters in the owning route's `validateSearch` and read them with `Route.useSearch()`.
- **Load screen data in route loaders.** Define server reads with `queryOptions` in the feature's `queries.ts`, or a shared `lib/` module when several features use them. Load them with `queryClient.ensureQueryData` and read the same options with `useSuspenseQuery`. Mutation invalidations use the factory's query key or its exported prefix. The root route owns `?run=` and preloads the drawer through the same transcript cache as the run page. Route pending and error components handle initial loading and retry.
- **Expose polling status.** Set `meta.refreshLabel` in each polling query factory. The shared page headings show its last successful refresh and report continuous failures while that query is active.
- **Expose page commands beside their controls.** Use `CommandButton` for button actions, or `usePageCommands` for an existing action plan. Register only available actions and include the affected entity in labels when a page has several. The palette uses the existing handler or button, including confirmation and form validation.
- **Keep optional reads local.** Statistics and run-statistics details use `useQuery` to retain the previous window during a change; details fetch only when expanded. Statistics failures stay in their section. Drawers use `enabled` to stop polling while closed, and display their own errors. Agent choices and GitHub changes load with their controls. Polling intervals are defined in the query factories; statistics results remain fresh for their one-minute refresh interval. The transcript query merges tail requests into the current cache, including earlier pages fetched during a refresh.
- **Keep dependencies in one direction.** Routes compose features; features use shared `components/`, `hooks/`, and `lib/`. Features never import another feature. Put UI rendered by several features in `components/<feature>/`, and shared data or hooks in `lib/` or `hooks/`. Use `~/` for imports outside the current folder and named exports in application code.
- **Keep components small.** Declare `type <Component>Props` above each component with readonly fields. Extract subcomponents before a component file reaches 300 lines. Vendored `components/ui/` and `components/ai-elements/` keep their upstream structure. Put display text in feature `strings.ts` files, or shared `lib/strings.ts` modules.
- **Colocate tests.** Put unit and browser tests beside their implementation in `src/`; Vitest discovers `*.test.ts`, `*.test.tsx`, and `*.browser.test.tsx` there. Shared fixtures are in the corresponding `lib/<feature>/` folder; the memory router and tooltip helpers are in `lib/testing/`.
- **The page talks only to an instance of its own release.** Vite embeds the version of `apps/web/package.json` as `webRelease` (`src/lib/version.ts`), and every request of `src/lib/api.ts` sends it in `X-Usine-Api-Version`. `main.tsx` reads `GET /api/versions` as soon as the client configuration loads, and `VersionGate` (`src/components/version-gate.tsx`) renders the app only once the instance's `release` is `webRelease`, or the read failed. Otherwise, and when a request gets 426 `api.version_mismatch` later, it renders the version-mismatch screen in place of the app, which names both versions and sends no other request; in a browser tab its **Reload** loads the page that the instance serves now. Its `app="desktop"` variant tells the person to install the app of the instance's release instead; no desktop app uses it yet. The change stream sends the same version header on each connection.
- **A rebuilt bundle needs no restart.** `@usine/server` reads `index.html` and `assets/*` from `@usine/web/dist` on every request, so after `pnpm build`, reload the page. Setup and sign-in read saved GitHub App credentials live; the final setup action activates the runtime. Changes to the `tracing` and `auth` settings, a worker's name or kind, an added worker whose kind differs from the running workers' kind, any `workers` change in setup mode, and a plugin that is added, removed, or given another package require a restart; other accepted configuration revisions, including a plugin's settings such as its webhooks, apply live.
- **Navigation is in `src/components/app-sidebar.tsx`**, built from the `sidebar` registry component. `src/components/configuration/navigation.tsx` has `PROJECT_PAGES`, `INSTANCE_PAGES`, and the breadcrumbs of project and instance pages. Screens render inside `SidebarInset` under a breadcrumb header; the panel has the viewport's height, and content below the header scrolls inside it.
- **Give a table's fill column `FillCell`** (`src/components/fill-cell.tsx`) instead of `w-full`. The column takes the remaining width, and its content wraps or is cut short instead of widening the table. Every other column shrinks to its content's narrowest width, so keep that content on one line, or give its cell a minimum width to wrap at.
- **Pick the page width.** `Page` takes `width="prose"` (default; content stops at 768px) for prose and short lists, or `width="full"` for tables and side-by-side layouts such as the configuration section.
- **Keep a list's place.** Set `list` on the `Page` of a list whose rows open other pages, so that it opens again at its last scroll position. For an area that scrolls on its own, such as a board lane, use `useKeptScroll` (`src/hooks/use-kept-scroll.ts`). The positions last until the browser loads the app again.
- **Keep the scale.** `src/index.css` defines the only five sizes: `text-xs` (12px), `text-sm` (13px, the default), `text-md` (14px), `text-lg` (16px), and `text-xl` (20px); [`DESIGN.md`](DESIGN.md#hierarchy) assigns their uses. Other size utilities generate no CSS; arbitrary sizes are off the scale. Headings are Inter semibold; `font-mono` is only for ids, item numbers, times, and code; counts and times use `tabular-nums`. Use sentence case everywhere, with no uppercase labels.
- **Run `pnpm lint` for the color and scale rules.** [`@shadcn/lint`](https://github.com/shadcn-ui/lint) checks `src/` outside `components/ui/` and `components/ai-elements/`. It reports literal colors, arbitrary values other than layout, inline styles, classes Tailwind can't generate, and class names it can't read. For a value computed at runtime, set a CSS custom property in `style` and read it with a utility, such as `h-(--chart-height)`. The local `usine` rules check the rest:
  - `usine/no-native-title-tooltip` checks DOM elements and registry components that forward `title`. Show plain text with `TextTooltip`, which also sets the text as the element's `aria-description` unless `repeats` says screen readers already read it, or use `Tooltip` from `~/components/ui/tooltip`; never a `title` attribute. The root route mounts `TextTooltipProvider`; a test that renders a component outside the route tree wraps it in one.
  - `usine/no-outset-state-indicators`: keep focus and selection rings inside the element with `ring-inset` under the same variant, and outline offsets at 0 or below.
  - `usine/no-raw-resize-observer`: observe sizes with `observeResize` from `~/lib/observe-resize`, which commits state before the browser paints.
  - `usine/no-em-dash-copy`: write UI text without em dashes; show an empty value as `None` in muted text.

**Instance > Settings** shows the server's running version, npm channel, upgrade mode, available version, and last rollback result. Above the buttons, it says what the upgrade does to the running attempts. **Upgrade now** restarts the server after a short handover, and the attempts resume; **Wait for running attempts** upgrades after they finish. The section draws the server's sentences, keeps its last state while the server restarts, and displays errors from the operator API. While a server restarts, a running run stays **Running** and shows the line of its `reconnection` view (`useReconnection` in `src/hooks/runs/reconnection.ts`), also while the page has no connection. Automatic mode can retry a version after an install rollback; a health-check rollback requires a manual retry.

When an admin refreshes the available version with `POST /api/upgrade/check`, a change to the offer sends a configuration notice. **Instance > Settings** reads the new status from `GET /api/upgrade`.

Needs attention groups unresponsive workers with their last answer time and buttons to open each affected run. Entries appear after three consecutive unanswered probes and clear when the worker answers or its affected attempts end. Dismiss and Undo apply to these entries.

A project's **Loops** page, at `/projects/<project>/loops`, opens on the **Flow** view; `?view=list` shows the **List** view, which lists that project's loops and the loops from legacy `loops/<loop>.md` files, which have no project. A loop opens at `/projects/<project>/loops/<loop>`. The project comes from the route, and the `?project=` parameter is removed. The Flow view (`features/configuration/components/loops/flow/`) reads every issue and pull request loop of one project and draws its label changes on an `@xyflow/react` canvas that pans and zooms. `lib/flow/layout.ts` computes every node position and line path, top to bottom: the project's labels in lane order, each loop below the first label it starts on, side by side when several share it, with a connector from each label it starts on into its header. A line to a later label leaves its row on the left, runs down the gutter beside the loop and along the corridor above that label, and enters its top; a line to the loop's own label or an earlier one leaves on the right, runs down to the corridor below its band, and goes up the side gutter right of every column, on its own track, into the label's side. A node's x depends only on the lane order and on which loops are under which label, so a change to a loop's rows moves no node sideways and moves only the nodes below its band. A label without a declared color gets an accent from `accentPalette` in `lib/flow/graph.ts` by its position, and `labelItems` derives the kinds of item that carry it. The canvas's nodes are in reading order (a label, its loops, the next label), which is the keyboard's order. A loop node's rows mark each moment with `MomentIcon` (`moment-icon.tsx`), and the node names its agent with `AgentBrain` (`components/agent-brain.tsx`). Selecting a loop opens `LoopDrawer` (`drawer/drawer.tsx`), fixed over the page's right side, with four collapsible sections: triggers (`drawer/trigger.tsx`), the agent and prompt (`drawer/agent.tsx`, `prompt-editor.tsx`), the label changes in the groups of `momentGroup` (`drawer/labels.tsx`), and the other settings (`drawer/settings.tsx`). The page's header row is sticky and has no visible title (`stickyHeader` of `ConfigurationPage`); it has **Unsaved changes** with **Save** and **Discard**, the view switch, and **New loop**, and the drawer starts below it. The canvas pans the selected node clear of it, and its zoom buttons are at the top left. A row, the drawer, or a loop node's row edits a draft. A draft (`lib/flow/drafts.ts`) is the loop's whole form JSON with the read it began from, which `readFlowLoop` reads with the API's `FlowLoopJson`, the fields that the Flow view draws: a label edit (`LoopEdit` in `lib/flow/edits.ts`) is applied to the Flow view's loop and written back with `writeFlowLoop`, and any other field is set at its path. The drawer checks the draft with `POST /api/configuration/loops/check` 350 ms after it last changed, and `problemPlace` in `lib/flow/model.ts` puts each problem of the check or of a refused save on its field or row. Selecting a label opens `LabelForm` (`label/form.tsx`, with `label/color.tsx` and `label/removal.tsx`) in a popover on its node, and **New label**, a slot below the layout (`labelSlot` in `lib/flow/layout.ts`), opens it for a new label. The form's name, color, description, declare, and delete edit a label draft (`lib/flow/label/drafts.ts`); the form checks the name against the project's labels, and the server checks the color and description through the draft endpoint 300 ms after they last changed. **Done** checks the current draft at once and applies it only when the server answers with no problems; a failed check keeps the form open with its error; a new name also renames the label in every loop of the project that uses it, as loop drafts (`RenameLabel` in `lib/flow/edits.ts`). Its lane edits the project's lanes (`lib/flow/lanes.ts`). `lib/flow/label/store.ts` is the one module that knows where label declarations and lanes are stored: the project's `label` entities, named `project/label`, and the project entity's `lanes`. A maintainer of the project changes both. **Save** sends `flowSaves` one after the other through the configuration store, each with the revision the page read: new and changed labels, the project, the loops, then deleted labels, so that a rename creates the new label before it deletes the old one. Each save has an id, and a save waits for the saves it names: the delete of a renamed label waits for the new label and for every loop and lanes save that used the old name. An entity whose stored value changed since then keeps its draft with the conflict; **Reload loop** reads the newer revision and drops the draft except the page's label renames, and a label or lanes conflict shows above the canvas with **Reload label** or **Reload lanes**; reloading a renamed label takes the rename back in the loop and lanes drafts. `LeaveGuard` (`leave.tsx`) asks before a navigation that drops drafts, and the route sets the project's ID as the React `key` of `LoopsFlow`, so another project starts without drafts. Pause and Resume use the loop pause action, not Save. The canvas opens at zoom 1, or zoomed out to the pane's width when the layout is wider, centered, and the page scrolls down a tall flow. Members who can't maintain the project get the view without editing controls; selecting a label then only shows its lines.

In **Instance > Settings**, admins can edit the **Supervisor persona** for every conversation. Turning off **Run a supervisor** preserves the text. Clear the field and save to remove the persona.

The configuration editor (`features/configuration/components/editor/form.tsx`) starts from the entity's stored value in its form, or from its text for a kind without a form, which the capabilities' `formKinds` list. Switching between the form and the text asks the server's draft endpoint for the other one, and a new entity starts from the template endpoint. A save is one `replaceConfigurationEntity` request, and a refused save shows its problems at their fields. While the person types, `useDraftProblems` (`hooks/entity-draft.ts`) sends the draft to the draft endpoint 300 ms after it last changed and shows the answer's problems at their fields, or above the text; an answer for an older draft never shows. A loop's form checks with `checkLoop` instead. The loop form takes its streams, their settings, and CEL completion from the capabilities' `streams`, and the worker forms take the worker kinds and the providers that take an API key from them too.

Loop form and text edits preserve a loop's `labels`, including its named `outcomes`. The loop detail lists each outcome with its `when` text and label changes. A Needs attention entry for a run whose final report named no outcome that usine could apply offers one button per outcome; picking one applies its label changes and closes the run as succeeded. The run page shows each attempt's outcome. When a report has no applicable outcome, or CI fails, times out, or ends incomplete after a handoff, the run page and drawer show the agent's report under **Final report**, after the failure.

Loop forms provide stream-specific payload completion for CEL conditions and Markdown prompt expressions, with debounced server checks. **New loop** on a project's **Loops** page creates the loop in that project. Loop lists and details link to that project. Repository and tag selectors offer only repositories and tags in that project, and agent choices use the roster. **Preview** lists up to 20 matching stored items, links each to its task, and renders the prompt for a selected item. Editing the draft clears the displayed preview. A schedule loop explains that it has no polled items. **Resume** requires confirmation after loading the saved loop's current match count; new loops remain paused until this action.

A run waiting after a provider capacity refusal shows the provider's message, the next attempt number, and the next try of its capacity group in its header. **Retry** starts the next attempt now, and **Cancel run** stops the wait. Capacity retries resume from the newest pushed salvage and never fail the run. Needs attention shows one entry for each capacity group at capacity, with the worker, or the gateway that holds the credential for the workers behind it, the time it started refusing, its next try, and the number of waiting runs.

**New project** in the sidebar creates a project, and the form on the project's **Settings** page changes it. A project has a slug ID, a display name, ordered repositories, and shared lanes. Repository choices exclude repositories assigned to another project. Lane label choices come from the selected repositories. Project forms support **Edit as text**. Repository forms edit registry names and tags.

Configuration entity headings include edit controls and a compact link to **Instance > Settings > History**, filtered by entity. The link shows the latest change's actor and relative time when available. History accepts paired `kind` and `identifier` search parameters, including names of deleted entities. **All entities** clears the filter. Diffs, older revisions, and confirmed reverts appear on History. Project maintainers can revert revisions that affect only the selected project or loop; instance admins can revert revisions across entities. **Cmd+Enter** or **Ctrl+Enter** submits the active editor form. Forms stop at 768px, and controls use larger targets and 16px input text on phones and touch devices.

**New issue** on a project board lets operators select a repository and publish the title and body with an optional writable lane. In a conversation, the permission request shows the full text before **Allow once**. The outcome links to the issue on GitHub.

A project board combines tasks from all project repositories. Cards show a repository mark and name when the project has several repositories; moves change labels in the card's repository. The task list has a repository filter, and the task page's repository control opens that filtered list. Old `/projects/<owner>/<name>/...` URLs redirect to the repository's project, preserving the repository on task links.

## Member authentication

The sign-in page supports GitHub user authorization and one-time links from `usine sign-in-link`. **Members** adds and removes members; role bindings grant their access. Browser sessions follow current role bindings, including grants added after sign-in. **Tokens** lists and revokes the signed-in member’s browsers and devices, explains browser access, and offers scope editing for device tokens. **Sign out** ends the current session. All browser writes include the session’s CSRF token.

Endpoint webhook mode shows **No webhook delivery received** in Needs attention after ten minutes without a verified delivery since startup or the last webhook configuration change. The entry identifies the public URL and checks for the App webhook active setting and secret. Dismiss and Undo apply. A verified delivery clears it, including a `ping`; polling continues independently. Settings shows the running endpoint mode and last hint time.

**Instance > Workers** provides **Run preflight** on each worker row and detail page. The action displays progress and refreshed checks, with remediation for failures. It is disabled with a reason while an attempt or preflight runs on the worker. `POST /api/workers/:worker/preflight` returns the stored checks and updates overview and Needs attention without a restart; busy workers return 409 `WorkerPreflightRejectedError`.

Loop forms accept an integer or CEL priority with payload completion. **Preview** shows each matching item’s evaluated priority and any evaluation errors. Overview’s waiting text includes the priority captured when the run requested its worker slot.

Loop forms offer fixed approval modes and an **Approval condition (CEL)** field
with payload completion and server diagnostics. Run headers, Needs attention,
and overview rows show the saved approval decision and available label actors.

Idle upgrade waits show the requested version in run headers, Overview's Running section, and worker rows. Settings offers **Cancel pending upgrade** while an upgrade waits. Needs attention links to Settings after an upgrade has deferred runs for ten minutes.

## GitHub App setup

`/setup` resumes App creation, credential recovery, installation discovery, and repository selection. A one-time sign-in link opens the setup session. The page posts a prepared manifest to GitHub and supports restoring existing credential JSON. After installation, GitHub sign-in enrolls the first admin and ends the setup session. **Add repositories** opens the existing installation repository picker. The `AppOwnedByOtherAccount` and `AppCredentialsRejected` problems have **Create another App** next to their fix link in setup mode (`GET /api/setup/runtime` returns `false`): after a confirmation, `POST /api/setup/replace-app` moves the credentials to a backup file, and setup reads its state again, which selects **Create a GitHub App** because `NoApp.replaced` is `true`.

After **Provider connections**, and in the same states, the optional **Supervisor** section (`features/setup/components/supervisor.tsx`) saves `settings.supervisor` through the configuration API: it reads the settings entity, sets `settings.supervisor`, and writes it with the entity's revision. Without a supervisor, it shows `SupervisorFields` (`components/configuration/supervisor-fields.tsx`, which **Instance > Settings** also renders) in its `row` layout: **Harness**, **Model**, and **Effort** on one line, with the harness's description in the popover of an info button (`components/info-hint.tsx`) instead of on screen; the popover opens on hover, on keyboard activation, and on a tap. **Effort** is a `SuggestedInput`, as in the agent form. The fields have the harnesses of `supervisorHarnesses` and the brain of the first agent whose harness is one of them; a form without a harness isn't sent, and a refusal's problems show under their fields. With one, it shows a one-row panel like a provider's: the harness's mark and name, the model and effort, the status, and a pencil icon button, **Change supervisor**, which opens the fields and moves the focus to the harness; **Cancel** and a save move it back to the icon button. The status is a `StatusNote` (`components/status-note.tsx`): an icon in the tone's colour, then the status in words. Before **Open usine** (`GET /api/setup/runtime` returns `false`), a configured supervisor's status is `Checked when usine opens`, and the section doesn't read the supervisor's status; with the runtime active, it is `Ready` in green, or `Not ready` in yellow with the reason under the line, inside the panel. **Save** is an outline button, so **Open usine** stays the page's main action and doesn't depend on the section. On phones, setup uses the 16px inputs and 44px targets of the configuration pages.

Run pages show **Preparing the attempt image** while a provisioned machine runs preflight and prepares the image and shared caches. The run header, summary, outline, and worker machine table show this state until the machine is ready.

Provisioned machines on Overview and Instance > Workers show their assigned attempt count and age. Idle machines are available for reuse. Statistics > Details lists machine starts by UTC day, worker, and provider, including machines that failed preflight.

## Access control

Each button reads the `can` entry of the action it calls, on the object it draws: a run, a card, a stalled item, a need, a loop, a project, a configuration entity or revision, or the merge check. A page or a menu entry that only some members see reads the session's instance entry of the read it loads (`useInstanceCan` in `lib/permissions.tsx`), and token scopes come from the session's `grantable`. The web checks no permission itself. Project viewers read data, operators act on runs and boards, and maintainers edit loops and lanes. Instance admins manage role bindings under Configuration. Tokens shows and edits permission ceilings and displays a new token secret once.

Members without role bindings can still open Tokens and sign out. Other pages explain that an instance admin must grant access.

## Item access

The loop editor offers **Exclusive** and **Shared** on item streams. The desk and board name the loop that holds the item while another loop's event waits.

## Waiting answers and cycle refunds

After a session waits 15 minutes for background work, Needs attention lists the work and offers **Return the answer now** to project operators. Cycle budget details and the desk distinguish refunded runs from charged runs.

## CI waits

The run header, drawer, and board card show **Waiting for CI** as a link to the pushed PR's checks. CI waits remain in flight in task lists and do not appear as attempts waiting for a worker. The ended session retains its transcript while the orchestrator observes checks.

An incomplete CI wait in **Needs attention** offers **Rerun** for each workflow ID. The button repeats all jobs. When CI passes on the recorded head, usine applies the completion labels and resolves the entry.

After failed CI starts a fix run, the source run shows a neutral handoff with a link to the continuing run. Task lists and board cards show the fix run's status and link. Only failures without an accepted fix request operator attention.

The run page lists **Prompt received by** disclosures in each attempt's details. Each disclosure shows the exact initial prompt sent to that child, including the rendered loop task and supplemental parent context. Older transcripts omit the disclosure.

The overview and desk queries use run and attempt summaries. Run and task detail queries provide task prompts and result text. Board and stalled-item **Run again** actions fetch run detail on demand before submitting the saved task and agent.

Board cards use compact run summaries and aggregate counts and usage. The task list retains each loop’s latest state and totals across full task history. Opening a card’s **Run history** submenu loads the complete run list from task detail.

## Data updates

One server-sent events connection invalidates scoped queries. Each query with a `refreshLabel` names, in `meta.read`, the contract read it makes (a key of the `staleness` table of `@usine/api/changes`, such as `operator.detail`) and the path parameters that the table's rules name; `invalidateChanges` (`src/lib/changes.ts`) refreshes the queries that the table makes stale, and the UTC day rollover refreshes the reads that declare it. The web holds no rule of its own, and a change of a kind that the contract doesn't know refreshes every read, as a reset does. Disconnected screens revalidate active reads every minute and show connection status in the refresh indicator. Navigation uses compact task identities; attention, boards, workers, and task run history have separate queries. Settled lanes load 50 cards per page, and task run histories load 25 runs per page. Long lists virtualize their rows. Route intent preloading fetches task and run pages on hover or focus. See [Change notices](../../docs/architecture/operator-surfaces.mdx#change-notices).

## Operator records

Operator records use nominal Schema brands. Construct summaries explicitly with
`RunSummaryView.make` and `AttemptSummaryView.make` when converting detail fixtures.
Decode JSON at the query or browser boundary. Synchronous callbacks use synchronous codecs.

Run `pnpm --filter @usine/web check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

**Provider connections** in setup and Instance > Settings lists the providers that a gateway or the local harnesses serve as the rows of one panel per destination (`ItemGroup`'s `panel` variant, `Item`'s `row` variant). A row is one line, the same height for every provider: its mark and name, its status, and its actions. A connected provider's status is a green check and the credential's kind; a subscription's reported expiry and last refresh open from the info button after it. Its actions are icon buttons whose tooltips name them (`components/icon-action.tsx`): replace the login, use an API key, and disconnect. A provider that isn't connected has a labelled button instead, **Connect Claude** or, for a provider with only an API key, **Use an API key**. A provider with a subscription login takes the login's name, Claude or ChatGPT; connect opens its authorization flow, and replace preserves the saved credential until authorization succeeds. The sign-in in progress and the API key form open under the row. API keys use masked inputs. Cancel ends an unfinished sign-in. Disconnect removes the credential and the gateway provider routing. On a phone, the status goes under the name. Only instance admins and setup sessions can access these controls.

Expiry and last refresh use the app's local date-and-time format. A missing local Claude Code or Codex command displays an installation instruction in its provider's row in place of connection controls. The other provider's controls remain available when its harness is installed.

Instance > Workers supports the boxd SSH provisioner with a region id that suggests `fra` and `nyc`, captured size, required snapshot, isolation, an optional comma-separated egress allowlist, and optional tailnet settings. Worker summaries identify boxd machines by size and region.

## Agent tools

The run transcript places each `ToolAction` beside the loop effects at the time the agent called the tool. The row shows the dotted tool name, arguments, state, and any failure. Read calls have only their usual transcript entries.

## Supervisor event rules

In **Instance > Settings**, admins can create and edit supervisor rules, check whether a rule is paused or inactive, open its history, and compare the number of event turns queued today with the daily limit.

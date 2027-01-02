---
title: Open the web UI
description: Open a local instance, forward its port over SSH, or switch between essential and full web pages.
---

Connect a browser to a running instance and open a project board.

## Prerequisites

- A running instance
- An enrolled member with project access, or shell access to the instance machine to generate a one-time sign-in link

## Procedure

1. For a local instance, open `http://127.0.0.1:7331` (adjusting the port if customized). For an SSH-only remote instance, forward its loopback port first:

   ```sh
   ssh -N -L 7331:127.0.0.1:7331 orchestrator.example.com
   ```

2. Sign in with GitHub, or run `usine sign-in-link` in the instance folder and open the printed link. Each link works once and expires after ten minutes.
3. Under a project in the sidebar, select **All tasks**, **Board**, or **Loops**.

## Check the result

The sidebar lists the projects you have access to. Each project lists its [runs](/guides/work-with-runs/#find-the-work-in-progress), then its pages. **Board** groups tasks into lanes and links to task pages and run drawers. If no project appears, ask an instance admin to check your role bindings.

Select a project to fold or unfold it. A folded project shows how many entries need attention and how many runs are in progress. An open project shows the first number only if it is higher than the number of its runs that wait for you, such as when GitHub access fails.

**Instance** stays at the bottom while the projects scroll. Select its name to fold or unfold it. The browser remembers what you folded.

For a shared URL, [expose the instance over HTTPS](/guides/expose-an-instance/). Authentication applies on loopback as well as behind a reverse proxy.

## Read task details

Hover over a board card’s run time to see the exact timestamp and what it measures. Hover over a failure or stall note to read the full message. A label’s tooltip shows its description when available. The **+** count lists the remaining labels.

In **All tasks**, hover over a task title, status time, or list of loops to see the full text or timestamp. You can also use Tab to focus a task title, a lane’s fold button, or a sidebar project with multiple repositories to see its tooltip.

Middle-click a board card, a task row, or a configuration row with a linked name to open its details in a new tab. Buttons and other links in the card or row keep their own actions.

If a run opened an issue, for example from a Sentry issue, that run belongs to the issue's task, even when no other loop has run on the issue. The item that the run came from appears under the title in **All tasks**, and beside the run in the history of the task page. If that run fails, only the task of its own item needs attention. The card of the issue that it opened has no **Retry** or other action for it.

When you open an item from a board lane, **All tasks**, or another list and go back to the list, it shows the same place. Reloading the browser page clears these positions.

## Essential mode

For a local instance or focused workspace, **essential mode** (`settings.web_pages: essential`) shows only the operational screens:

- **Overview** (without **Statistics**)
- Each project's **All tasks**, **Board**, and **Loops** (Flow view, list, and loop pages)
- Task pages and run pages (including the run drawer and actions such as **Approve** and **Retry**)
- **Conversations** and the header supervisor inbox while the supervisor status is **Ready**

Instance administration pages, project **Settings**, **Tokens**, and **Statistics** are hidden; opening their URLs shows **Page not shown**. As an instance admin, you can still open `/setup` to manage provider connections and configure the supervisor.

To switch between `essential` and `all`:

1. From the instance folder, run `usine config edit settings instance` (or set `web_pages` under `settings` in `usine.yaml` before the first start).
2. Set `web_pages: essential` or `web_pages: all` and save.

Open browser tabs update immediately without a reload. See [Web pages](/reference/configuration/settings/#web-pages) for full details.

## Choose where a conversation runs

A conversation with the supervisor can run on the instance, or on your own computer with your Claude Code or Codex sign-in. To add a computer, [turn it on in the desktop app](/guides/use-the-desktop-app/#run-conversations-on-this-computer). It runs your conversations while the app is open, also those that you continue in the browser.

Select **Runs on** below the message box, and choose **Instance** or one of your computers. Each place says which agent and sign-in it uses, or why it can't run your message, such as **Not connected**. On a computer, you can also choose **Agent**, **Model**, and **Effort**. The **Model** list has the models that the agent reports, then the other ones of the [model catalog](/reference/configuration/models/). The **Effort** list has **Default**, for the effort that the agent uses on its own, and the efforts of the model. Both accept another value that you type. The conversation keeps its place until you choose another one. The web UI shows **Runs on** only if you have a computer.

Under each answer, a line says where it ran, such as **Ran on MacBook Pro · Claude Max**. If your computer isn't connected, the message shows **Waiting for MacBook Pro to connect.** If your computer already runs as many conversations as it can, the message shows **Waiting for MacBook Pro to finish another conversation.** In both cases, select **Run on the instance** to run only that message there now, or **Cancel**. If the computer disconnects during an answer, select **Try again**. After **Usage limit reached. Resets at 3:45 PM.**, select **Try again**, or **Run on the instance**, which sends the message again and moves the conversation to the instance.

If you remove a computer, its conversations still name it under **Runs on**. Choose **Instance** or another computer to continue them. If the instance can't run a conversation that's on it, the message box asks you to choose another place.

To rename or remove your computers, open **Settings > Supervisor**. [Essential mode](#essential-mode) hides that page. In **Settings…** of the desktop app, you can then remove each of your computers and rename the one that the app runs on, as long as the instance's supervisor is **Ready**.

## Create a GitHub issue

With `operate` access, select **New issue** on the project board. Choose a repository, enter the title and body, and select **Create issue**. The board normally shows the issue immediately.

If GitHub creates the issue but usine can't update the board, the dialog still closes. Check GitHub before you submit the issue again. The board shows the issue after the next successful refresh.

Choose a writable **Destination lane** to apply its labels at creation and start matching loops. **No lane** creates the issue without labels. It appears in **Unmapped** unless a configured lane matches open issues by state.

## Board layout and live updates

Open screens subscribe to live change notices over `/api/changes` (server-sent events) and refresh only the affected data. The footer status indicator displays **Live** when connected and **Idle** when disconnected, falling back to a one-minute poll until the stream reconnects. A page that couldn't load during a restart of the instance loads again when the stream reconnects. When serving the UI behind a reverse proxy, disable response buffering for `/api/changes` and allow long-lived connections.

On a project board, each lane appears in one row:

- **Unmapped** shows tasks that match no configured lane and starts open when it contains an open issue or pull request.
- Lanes with only closed items (such as **Done**) and an empty **Unmapped** lane start folded to a rail with their count. Select a rail to expand it or use the lane header button to fold it again; your browser remembers the choice per project.
- Card moves appear optimistically until GitHub confirms the label update; a failed write restores the previous lane and shows the error.
- **Runs without a card** lists runs whose items have no board card (such as schedule loops), with the name of each item. If a run opened an issue, its row links to the issue's task.

# usine-rune

Native Rust desktop client for `usine`, built with [Rune](https://github.com/anomalyco/rune) (`wgpu` / Metal) and `rune-kit`.

For Windows, Linux, and macOS downloads, Homebrew installation, auto-updates, and user setup, see [Use the desktop app](../docs/src/content/docs/guides/use-the-desktop-app.md). For release channels, CI signing and notarization, and manifest publishing, see [Releasing Usine Desktop](docs/releasing.md).

In **Instance > Settings**, edit the supervisor persona, set a daily event turn limit, and manage supervisor rules. In **Loops**, choose **Exclusive** or **Shared** item access for issue and pull request loops. See [Configure the supervisor and loop access](../docs/src/content/docs/guides/use-the-desktop-app.md#configure-the-supervisor-and-loop-access).

The [configuration editor](../docs/src/content/docs/guides/use-the-desktop-app.md#edit-configuration) shows line numbers, file errors, and the latest change. Inspect the gutter at different widths with the debug scenes `editor-9`, `editor-99`, and `editor-1000`. Use `editor-file-error` for a failing expression and `editor-changed-by` for the revision author and relative time.

The agents list marks an agent whose model no connected worker offers, and the agent's inspector has the server's sentence. Inspect both with `--scene agent-model-warning`: select the marked row to open the inspector.

Configuration forms preserve keys that the server supplies even when the desktop app has no control for them. Changing a worker kind removes settings specific to the previous kind.

[Factory setup](../docs/src/content/docs/guides/use-the-desktop-app.md#set-up-a-local-instance) suggests the GitHub App owner, lists fixes for each access problem, and lets you recheck GitHub access. It warns when a personal token lacks workflow access and shows supervisor readiness above the optional form.

Inspect the setup flow with `--scene setup-access-problems`, `setup-workflows-withheld`, `setup-personal-unavailable`, `setup-supervisor-ready`, or `setup-supervisor-not-ready`. The owner hints use `setup-no-owner`, `setup-organization`, `setup-user`, `setup-unknown-owner`, `setup-missing-owner`, and `setup-several-owners`.

[Edit configuration](../docs/src/content/docs/guides/use-the-desktop-app.md#edit-configuration) covers loop repairs, scheduled and plugin triggers, plugin settings, and switching between forms and YAML or Markdown.

In **Loops > Flow**, open **Loop actions** beside **Preview** to edit the loop source, view its history, or delete it after confirmation. Use `--scene loops-menu` and `--scene loops-source` to inspect the menu and the text editor. Use `--scene loops-plugin` and `--scene loops-plugin-only` to inspect loops on the stream of a plugin, and `--scene loops-flow-opened-issue` and `--scene loops-drawer-opened-issue` to inspect a loop that labels the issue that its run opened. Use `--scene loops-flow-sources` to inspect the marks that show where the items of a loop or a label come from.

## Projects and board lanes

The board loads more cards when a lane has 400 pixels or less left to scroll. Use `--scene project-settings` to inspect lane drag handles, repository label statuses, lane counts, and matching loops. Hover over **Core** in the sidebar to see the repository count. See [Manage project repositories and lanes](../docs/src/content/docs/guides/use-the-desktop-app.md#manage-project-repositories-and-lanes).

## Desktop plugins

[Customize the desktop app](../docs/src/content/docs/guides/customize-the-desktop-app.md) with `init.js`, or [write a desktop plugin](../docs/src/content/docs/guides/write-a-desktop-plugin.md). **New desktop plugin…** copies the example in `examples/desktop-plugins/hello`. The example in `examples/desktop-plugins/workers` draws a table with a meter and a relative time. Inspect the dialog with `--scene desktop-plugins`, `desktop-plugins-detail`, `desktop-plugins-detail-requests`, `desktop-plugins-detail-error`, `desktop-plugins-detail-used-key`, or `desktop-plugins-empty`, the dialog that creates a plugin with `new-desktop-plugin` or `new-desktop-plugin-exists`, and the entries of scripts with `status-bar-script`, `status-bar-script-hover`, `status-bar-script-error`, `status-bar-script-many`, `sidebar-plugin-section`, `sidebar-plugin-section-folded`, `agent-plugin-section`, `agent-plugin-section-error`, or `worker-plugin-section`. Inspect a page with `plugin-page`, `plugin-page-loading`, `plugin-page-error`, or `plugin-page-missing`, and its row in the command palette with `plugin-page-palette`. Inspect a card with data from another service with `overview-script-request`. Inspect every node that a script can draw with `plugin-nodes`. Inspect the entries of the app that scroll with `status-bar-long-instance`.

## Task and run navigation

[Reopen tasks and runs](../docs/src/content/docs/guides/use-the-desktop-app.md#reopen-tasks-and-runs) describes the in-memory limits and hover behavior. Use `--scene task-from-card` to inspect the header before the task response arrives. Use `--scene tasks-opened-by-run` for a task whose issue a run opened, and `board-opened-by-run` for the same run under **Runs without a card**. The UI keeps each task validator and run cursor with the retained detail. The actor shares in-flight reads between hover and navigation and tracks list freshness across change notices.

A right click on a row opens the [menu of its item](../docs/src/content/docs/guides/use-the-desktop-app.md#right-click-a-row). Give the row `.row_menu(of)` after its key, where `of` is a `RowItem`, and add its entries to `entries` in `src/ui/components/row_menu.rs`. The **⋯** button of a card or a run opens the same list, through `menu_button`. The shell mounts the one open menu, and `AppState::row_menu_open` tells a row to stay lit under it. Leave out an entry that the item doesn't offer: the menu dims nothing. `link.copy:<command>` copies the address that a command of a page gets from `Command::address`. Inspect the menus with `--scene tasks-row-menu`, `board-row-menu`, `board-uncarded-menu`, `task-row-menu`, `overview-running-menu`, `overview-recent-menu`, `worker-run-menu`, `sidebar-page-menu`, `sidebar-project-menu`, `sidebar-agents-menu`, `sidebar-run-menu`, `sidebar-conversation-menu`, `conversations-chip-menu`, and `breadcrumb-menu`.

## Task details

On [the task page](../docs/src/content/docs/guides/use-the-desktop-app.md#review-a-task), select **Download JSON** to save a step output. Use the debug scenes `task-multi-repo`, `task-truncated`, `task-files-no-attempts`, and `task-files-no-commits` to inspect the repository filter, GitHub link, and comparison messages. Use `task-merge-check-failed` for a merge check that failed, `task-merge-refused-run` and `task-merge-refused` for the card of a refusal that names a run and of one that doesn't, and `task-results-loading` for the history before the results of its runs arrive.

On **Files**, select line numbers and choose **+** to [comment on a diff](../docs/src/content/docs/guides/use-the-desktop-app.md#comment-on-lines-of-a-diff). Use these debug scenes to inspect it:

- `task-files-line-hover`, `task-files-comment-box`, and `task-files-comment-destination`: the **+** button, the box, and the menu of its destinations
- `task-files-comments-pending`, `task-files-comments-mixed`, `task-files-comments-list`, and `task-files-comment-deleted`: comments that wait for you to send them
- `task-files-comments-failed` and `task-files-comments-sent`: what a send leaves in the diff
- `task-files-note` and `task-files-note-popover`: the status and the answer of the supervisor

The app saves unsent comments in `review-comments.json` in its data directory, for each instance and member. It renames a file that it can't load to `review-comments.json.bad` before it saves again.

Use the `task-walkthrough`, `run-tools`, and `history` scenes to inspect syntax highlighting in code excerpts and diffs. The walkthrough caches syntax colors and word backgrounds for both **Unified** and **Split** views. Inspect `task-walkthrough` and `walkthrough-tables` also at 960x620, the smallest window, where wide tables and diagrams scroll sideways.

## Run details

[Inspect a run](../docs/src/content/docs/guides/use-the-desktop-app.md#inspect-a-run) on the run page or in the drawer. Both have the header in `src/ui/run/parts/header.rs`: the issue, a line of facts, and the actions that `action_plan` allows. They warn about personal token access, and offer retries with the current agent when its definition has changed and the server allows it.

The run page and drawer share reading positions, expanded transcript details, and unread counts. The app saves positions for up to 20 runs for 30 days in `reader.json`. On the run page, the outline follows the first visible entry. Select a checkpoint to scroll to it.

The scenes `run-header-*` and `run-drawer-header-*` show the header in each state, with its menu and the card of the state, and `sidebar-running-*` the runs of a project in the sidebar with their card. Use `--scene run-earlier-stop`, `run-paused`, or `run-creating` to inspect waiting runs. Compare `run-token-read` with `run-token-write` and `run-long-output` with `run-long-output-expanded`. The `run-ansi-output` scene shows terminal output in each ANSI color. The `run-trigger` scene opens the copyable JSON payload. Compare `run-resume-running` with `run-resume-ended` for the resume details of a session. The scenes `run-message-*` show the [message box](../docs/src/content/docs/guides/message-an-agent.md) in each state of the agent, on the page and in the drawer. `packages/core/test/fixtures/run-message-box.json` has the button and the requests of each state, for this app and the web app.

## Status bar and app settings

The [status bar](../docs/src/content/docs/guides/use-the-desktop-app.md) shows the cost and tokens so far of the running runs. Use `--scene status-bar-usage`, `status-bar-usage-partial`, or `status-bar-usage-tokens` to inspect an estimate, a run without a price, and tokens alone. The `app-settings` and `app-settings-focus` scenes open the page **App settings** with the badge switch on every platform, although the app hides that switch on Linux. `app-settings-all`, `app-settings-login-off-in-system`, and `app-settings-no-tray` show its other switches and the lines under them. `app-settings-experimental` shows it with tabs on, and `app-settings-sign-in` in place of the sign-in screen.

## Menu bar and system tray

`src/menu_bar/` owns the [icon and its menu](../docs/src/content/docs/guides/use-the-desktop-app.md#use-usine-from-the-menu-bar-or-system-tray). `model.rs` builds the menu from `AppState` as plain data, `icon.rs` holds the native tray, and `window.rs` hides the window and quits. `state/run/subject.rs` names a run or an entry by the issue it started from, for the menu, the sidebar, and **Overview**. A headless run makes no icon, so the tests read the model. A window that you open with `--scene` makes no icon either, doesn't change **Open at login**, and quits when you close it. A press on an item runs a registered command, such as `need.approve:<entry ID>`.

On macOS the icon is the brand mark in one color, drawn in code. On Windows and Linux it is a PNG from `packaging/tray/`, which `scripts/generate-icons.sh` renders with each number. Use `--scene quit-confirm` to inspect the question before a quit that interrupts runs, `--scene conversations-quit` for one that stops a conversation of a remote instance on this computer, and `--scene quit-waits` to inspect the wait for the local server after it. `quit-waits-no-step` shows that wait while no run is in a short step. The runs and the conversations of the local server continue when the app opens again.

## Command palette

Press **Command+K** on macOS or **Ctrl+K** on Windows and Linux. [On this page](../docs/src/content/docs/guides/use-the-desktop-app.md#find-page-actions) lists commands from the active page or run drawer. Use `--scene task-palette` to inspect task moves, merge, and history actions.

## Action feedback

On **Overview** and in the notification tray, a pending action disables the other buttons on that entry. A successful action removes the entry immediately. After a board move succeeds, you can move another card while the board syncs. See [Find page actions](../docs/src/content/docs/guides/use-the-desktop-app.md#find-page-actions).

## Member access

Without [project access](../docs/src/content/docs/guides/use-the-desktop-app.md#visible-pages-and-essential-mode), the sidebar offers **Tokens** and **Connections…**. The app checks posting access for each conversation scope and intervention access for each live run. If permissions block every run action, the action bar shows the server's explanation. Use `--scene tokens-operations-unread` to inspect a failed read of the operations of the plugins.

A member who can't move a card can't drag it, and its menu has no **Move to**. A member who can't merge sees **Merge** greyed, with the reason in its card. **Revert** in the configuration history follows `can.revertConfigurationRevision` of the revision in the same way.

The **Loops** page is read-only unless the last read of the project's configuration entity allows `can.replaceConfigurationEntity`, and **New loop** needs the project's `can.createEntity.loop`. The drawer then shows each field as a fact and doesn't ask the server to check the loop. A failed reload of that entity, such as with **Reload lanes**, also ends edit access.

`YamlEditor` (`src/ui/loops/state/yaml.rs`) holds the text of the drawer's **YAML** tab with the revision and text that it was loaded from. Only a load or the editor's own save changes that base, and a save sends it. The server can store a save formatted differently, and its reply doesn't have the stored text. `LoopText` therefore tells the text of a read (`Stored`) from that of a save (`Sent`), and a save from the drawer or from **Edit as text** makes the base `Sent` until a read of the page has that revision. If the reply lists no change of the loop, the save changed only the formatting, and the base keeps the text from before the save. If the configuration has a newer revision when the next save arrives, the core writes over it only if the loop is still the same. For a `Sent` base, it first reads what the server stored in the last revision in which a save changed the loop. If that read fails, the save fails with that error, and **Save** tries again. Text without an edit follows each read. Each save has a request ID, and only the reply with that ID makes **Save** available again, so a late reply from an earlier visit to the project leaves the running save alone. `src/ui/loops/state/reads.rs` keeps the last read of each loop, apart from what a save stored and no read has yet.

Use `--scene board-menu-read-only`, `--scene task-read-only`, `--scene conversations-read-only`, `--scene loops-read-only`, `--scene loops-drawer-read-only`, `--scene run-without-intervene`, `--scene run-access-denied`, `--scene history-read-only`, or `--scene no-project-access` to inspect these states.

## Supervisor conversations

[Message the supervisor](../docs/src/content/docs/guides/use-the-desktop-app.md#message-the-supervisor) from a conversation or the run drawer. Attach files with the picker, paste, or drag and drop. Sent messages stay visible while the thread refreshes. The thread shows image previews, download links, live reasoning, operation targets, and reported token and cost totals. The composer shows context usage when available. The sidebar, toolbar, and inbox refresh their unread counts from the server when the window regains focus.

On a remote connection, [conversations can run on this computer](../docs/src/content/docs/guides/use-the-desktop-app.md#run-conversations-on-this-computer). The core runs `usine computer <origin> --report` for each saved connection whose switch is on and that has a sign-in, also while another connection is open. It uses the server entry of local instances. Each command writes to `computer.log` and starts again after an unexpected end. It stops when the member turns off the switch, signs out, or disconnects, also with a token from the command line, when the connection gets another address, and when the app quits. A link that ended for good, such as for a version that doesn't match, starts again on **Check again** or when the app reconnects to the instance. The same applies when the app can't use the files with this computer's IDs, `computer-id` and `computer-ids.json` in its data folder: it starts no link then, and never replaces a file that it can't read or that holds anything other than IDs. Each connection gets its own new ID when its instance removed the current one, and its link starts once that ID is saved. When the app finds `computer-ids.json` damaged, it writes `computer-id.new` beside it. Once a member deletes the damaged file, that ID replaces the one in `computer-id`, so every connection gets a new ID. If the app can't use `computer-id`, it keeps both files until the member repairs or deletes `computer-id`. If it can't use `computer-id.new`, it first writes another ID there. If they restore the file instead, the app deletes `computer-id.new`. Either way, it starts no link until it has changed these files. `crates/core/src/runtime/computer.rs` holds these processes, the checks of the agents, and their sign-in. An instance runs turns by its own report of the agents, so `computer/reports.rs` asks each instance whose switch is on to have its link check again: always after **Check again**, and after another check when the result differs from the last one that the instance was told of. It asks once the link is connected and no check runs. No timer asks an instance that didn't take the check: it's asked again after the next completed check, or when the link connects again. Two answers can arrive in either order, so the app shows neither: it reads `GET /api/computers` again after each. Until it has read the report of the last request, `ThisComputer::reporting` is set, and **Runs on** also offers the agents that can run by the check here. After that, the instance's report decides. The sentences about computers come from `packages/api/src/computer/sentences.json`, which the web UI shows too. Inspect the states with `--scene computer-signed-in`, `computer-not-installed`, `computer-not-signed-in`, `computer-update-required`, `conversations-runs-on`, `conversations-checking-agents`, `conversations-computer-offer`, `conversations-turn-waiting`, `conversations-usage-limit`, and `conversations-quit`.

A turn's `notice` from the server shows as a line above the turn. Inspect it with `--scene conversations-restarted`.

The sidebar has two slots: `sidebar` scrolls, and `sidebar.bottom` stays under it, at most half as high as both. Inspect it with `--scene sidebar`, `sidebar-folded`, `sidebar-mixed-runs`, `sidebar-projects-folded`, `sidebar-instance-folded`, `sidebar-run-without-project`, and `sidebar-plugin-section`, and with `sidebar-six-projects` also at 1360x560.

The sidebar and the inbox share one filter, which `AppState::listed_conversations` applies. Inspect its menu with `--scene sidebar-conversations-filtered`.

The Flow editor lists the selected stream's expression fields from the connected server. Search by path to insert a field in a condition or prompt. You can also copy paths from the repository selector and the project label form.

The board supports GitHub issue creation in a project repository, with optional labels from a writable lane. **Needs attention** on Overview and in the notification tray links to pending supervisor conversations and lets operators return an answer while background work is running. The Flow editor preserves cycle refunds on loop outcomes. In instance settings, **Check** requests fresh server upgrade status when the session permits it.

## Needs attention

[Review items that need attention](../docs/src/content/docs/guides/use-the-desktop-app.md#review-items-that-need-attention) on Overview or in the notification tray. Both group entries by kind, show relative times, and link to the full Markdown notice and the source item. Overview also shows approval reasons for running and recent runs.

The title, the message, and every button that changes something come from the entry's `notice`, and the button on a stalled item is its `stalled.action`. `render_notice_action_button` in `src/ui/stall.rs` draws both. It disables a button that the server refuses, with the reason as its tooltip, and an action with `confirm` opens the confirmation dialog first. Don't build a button from the entry's `can`: add the action to the notice on the server, so that the web app shows it too. **Removed workers** in **Instance > Workers** draws the same button from the worker's entry, because the Workers read lists a removed worker only while it runs attempts. The app adds only links, **Return the answer now**, **Cancel run**, and **Dismiss**.

Buttons share pending state across views and show errors inline. Inspect the entries with `--scene need-kinds`, two approvals of one loop with `--scene need-approvals`, an approval of a run on a Sentry issue with `--scene overview-approval-plugin-item`, runs on Sentry issues in the lists of running work with `--scene overview-running-plugin-item`, and the confirmation with `--scene discard-leftovers`.

## Live updates

The runtime combines change notices and limits how often each read starts. Run transcripts and active conversations update at most every 250 ms, board and task views every second, and statistics every 10 seconds. While the window is hidden, the runtime keeps attention and unread counts up to date, reads the desk for the menu of the icon, and queues one refresh per affected view. Change notices start a read of the desk at most every 10 seconds; a write, such as an approval, reads it at once. See [Live updates](../docs/src/content/docs/guides/use-the-desktop-app.md#live-updates).

## Architecture

The Cargo workspace contains three crates with `#![forbid(unsafe_code)]`:

- **`usine-rune-core` (`crates/core/`)** — Pure-Rust backend crate with no GUI dependencies:
  - Login-shell `PATH` discovery with marker-delimited parsing and a non-secret allowlist cache (`shell_env.rs`)
  - Idempotent essential-mode workspace bootstrap (`bootstrap.rs`)
  - Managed local `@usine/server` child process lifecycle with bounded log rotation, secret redaction, rolling crash-window backoff, and a two-stage shutdown that leaves the server time to hand its runs over, over `SIGTERM` or, on Windows, its standard input (`server/`)
  - Async HTTP client with local member-session upgrades and a shared connection pool for remote API requests and events (`api/client/`)
  - Chunk-safe SSE change stream (`GET /api/changes`) with `Last-Event-ID` reconnection (`api/sse.rs`)
  - Files of `init.js` and the plugin folders: discovery, manifest checks, and the watcher (`plugins/`)
  - Background Tokio runtime actor and headless live smoke test (`runtime/`)
- **`usine-rune-plugin-contract` (`crates/plugin-contract/`)** — What scripts can import, declare, and read. See [its README](crates/plugin-contract/README.md).
- **`usine-rune` (`src/`)** — Native GPU-rendered Rune desktop app:
  - Script host for `init.js` and plugins: engines, limits, registration, status bar entries, sidebar sections, cards, inspector sections, and pages (`plugins/`)
  - Semantic theme tokens (`theme.rs`, `theme/icons.rs`) and the themes that the operator chooses from (`theme/palettes/`)
  - Reusable UI primitives for pages, cards, badges, controls, forms, tables, gates, and toasts (`ui/components/`)
  - Essential-mode screens: Overview (without Statistics), Project Board, Tasks, Task detail with PR merge check and merge, Run detail with Markdown transcript and live Steer composer, Loops, conditional Supervisor Conversations (one-time approval or denial only), Setup, and `⌘K` command palette (`ui/`)

[Check when a page last updated](../docs/src/content/docs/guides/use-the-desktop-app.md#check-when-a-page-last-updated) explains refresh warnings, retries, and how to finish GitHub setup.

### Commands that open pages

A control that opens a page runs a command, so a key and a script can do the same. The palette lists the commands of the pages in the navigation, and of the run or conversation that a drawer or panel shows. It leaves out commands on one item, such as `repository.open`, and those marked `unlisted`, such as `rule.new`. `page_call` in `src/commands/pages.rs` gives the command of each `Route`. In a page, run it with `AppState::follow_link`, which fades to the next page. The state methods that open a page take a `CommandScope`, which only `crate::commands` can create. `src/commands/tests/controls.rs` lists controls with the command that each one runs. Add a row there for a new control. A control in memoized content or in a virtual row can't supply a command of the page, because it isn't built in every render.

A control that opens a page also opens it in a normal tab on a middle click and on **Enter**: add `.opens_page(call)` from `OpensPage` to the element that has the press. While tabs are off, a middle click then does what a click does. For a click, run the command with `AppState::follow_link` when the control is on the page of the tab, so that this page keeps its tab. Use `follow_link_beside` or `run_command` for a control outside the page, such as one in the sidebar or the notification tray. All three read the modifier of the click.

### Themes

A theme is a set of `UsineColors` under a stable ID. To add one, copy the file of a theme in `src/theme/palettes/`, declare its module in `src/theme/palettes.rs`, and list its `preset()` in `first_party`. The theme then shows in **App settings** and in the command palette. The tests in `palettes.rs` check its contrast, and `src/ui/tests_design/surfaces.rs` renders every scene in it. `AppState::register_theme` adds a theme for an owner other than the app. `init.js` and plugins can't add one yet.

In a view, use the tokens of `theme.colors`. A color literal, or a branch on `theme.kit.dark`, looks wrong in other themes.

The tokens for the accent and the states are for dots, bars, borders, and icons. Give text in one of these colors `theme.ink(color)`, the shade of the color that reads in the theme. `Pill` and `Callout` do so themselves.

Give a detail that the operator reads, such as a time, a count, or a line number, `theme.detail_ink`. `text_faint` is too weak for text: use it for placeholders, disabled text, separators, and icons. Light a row under the pointer with `hover_subtle`, on which `text_muted` and `detail_ink` still read. On the fill of a selected row, use `theme.row_detail_ink(true)`, and in a box with the fill `surface`, `theme.control_ink(color)`.

### Experimental features

`src/config/experimental.rs` in `usine-rune-core` lists the features that the operator turns on under **Experimental** in **App settings** or under `experimental` in `config.json`. To add one, add a line to `flags!`: the switch, the reading, and the saving follow the list. Ask with `AppState::is_on(flag)`. Mark the commands of the feature with `Command::experimental`, so that no key, palette row, or script runs them while it is off. In content that is memoized, read the flags with `rune::provided::<Experimental>()`.

### Tabs

Tabs are an experimental feature, and most scenes show the window without them. A scene or a test turns them on with `AppState::show_tabs`. Without tabs, `Workspace` holds one tab that no strip shows, every page replaces the one on screen, and the top bar has the breadcrumbs in the place of the strip.

[Work in tabs](../docs/src/content/docs/guides/use-the-desktop-app.md#work-in-tabs) describes how pages open and close. `TabKind` says whether a tab is temporary, normal, or pinned, and `AppState::show_page` picks the tab of a page. What keeps the temporary tab when the operator types on its page is in `src/state/workspace/typed.rs`: add the text of a new form there. `AppState::route` is the page on screen, and `Workspace` (`src/state/workspace/`) holds the route of every other tab. `Route::tab_key` says which routes share a tab. The app saves the tabs of the 20 connections used last in `workspace.json`.

The second press of a double click keeps the tab in which the first one opened a page. If the page changed, the second press does nothing else, because the window puts an invisible element at that point for the system's double-click time (`src/state/second_press.rs`). A key press ends that time, also one of Ctrl or Command alone: `App::modifier_keys` sends those to `on_key`, which ignores them otherwise. The window handles each key when it arrives (`KeyboardDispatch::Immediate` in `src/window.rs`), so the element is gone before the next press. A headless runtime queues keys, so a test draws `rt.frame(0.0)` after one. A test that presses the same point on two pages has to let that time pass with `rt.frame(1.0)`.

Rune forgets the position of a scrolling area that leaves the screen. `page_scroll` keeps it with the tab. After another page takes the tab, only the pages in `Route::is_list` open at their last position again. Pass any other scrolling area of a page to `keep_scroll` before you add its scroll bar, and add it to `every_scrolling_area_of_a_page_comes_back_in_place` in `src/state/workspace/tests/scrolling.rs`. The diff on **Files** reports no offset, so the tab keeps the row at its top instead, one for each pull request and each attempt you compare, and saves them as `rows`.

The strip draws the title of the temporary tab in italics. Rune's own pinned tabs show no title. The strip therefore gives a pinned tab of the app the status that `TabStrip::busy_indicator` draws, which is the pin here. Inspect the strip with `--scene tabs`, `tabs-temporary`, `tabs-pinned`, `tabs-many`, `tabs-list`, `tabs-recent`, `tabs-menu`, or `tabs-unsaved`, and the breadcrumbs with `tabs-breadcrumbs`.

### Page layout

Use `ui::components::page_header` for the page heading, optional mark, metadata, and actions. Use `page_scroll` for scrolling pages and `page_frame` for fixed headers. Every non-split page uses the available content width and places navigation tabs directly below the heading. The headless tests in `src/ui/tests_design.rs` and its submodules check the registered scenes at 1360 × 860 and 960 × 620, stationary settings tabs, and rendering in every theme.

Use theme text styles, and `ControlSize::Small` for compact buttons. Page frames use 24 points of horizontal padding and 20 points of vertical padding and section spacing. Use `standard_card` or `nested_standard_card` for full-width columns with 16 points of padding and 12 points between children.

For custom layouts, use `panel_card` for cards, `surface_card` for nested surfaces, and `overlay_surface` for floating panels. Pass a row or column to the builder and set the spacing on the result. Mount kit dialogs and popovers with `ThemedOverlay::mount`. Dialogs are 520 points wide. Use `theme.kit.radius.md` for inputs, `xs` or `RADIUS_XXS` for small marks, and 999 for pills and circles.

Keep the default `note` role of a `Callout` for existing failures, so that screen readers can read them without interrupting on mount. Set `.role("alert")` only when the current read or action fails.

In a table, give the name or title column a minimum width with `Column::Flex`. It takes the remaining space after the fixed columns. The header and rows scroll together horizontally inside the card, with a scroll bar that shows while the columns are wider than the card. For a virtualized list, use `sticky` to keep the header above the vertical scroll area.

Rune paints borders inside the element. Use `.border_layout()` when a child has a background that reaches the border. Use `inset_header_corners` for a filled header inside a one-point border. Choose `border_subtle` for dividers, `border_input` for fields, `border_strong` for emphasis, and `border_overlay` for floating panels. Use `tone_border` for state colors and accents.

### Controls

Before you add a control to a view, look for it in this table. A component without a crate is in `ui::components`. The last column has scenes that show the control. `controls` shows the states and sizes of the controls in one image:

```sh
cargo run --manifest-path apps/rune/Cargo.toml -- --snap /tmp/controls.png --scene controls --size 1360x1060 --scale 2 --settle
```

| Control | Component | Scene |
| --- | --- | --- |
| Button | `rune_kit::Button`, `rune_kit::IconButton` | `controls` |
| Button that asks before it deletes | `two_step_danger_button` | `controls` |
| Switch | `Switch`. Pass the text of its label as the name for screen readers. | `controls` |
| Setting moved by a command | `SwitchRow` | `controls`, `app-settings` |
| Checkbox | `Checkbox`, which shows its name beside the box | `controls`, `tokens`, `loops-drawer` |
| Switch between views, or one of a few options | `SegmentedControl`. The segments wrap to more rows where they don't fit in one. | `controls`, `loops`, `agent-detail` |
| One of many options | `rune_kit::Select` | `controls`, `app-settings-themes` |
| One of many options, all in view, also with a description of each | `OptionList` with `ListOption` | `controls`, `agent-detail-efforts`, `agent-detail-default-effort` |
| One of many options, or another value that the operator types | `ValueSelect`. Show what it builds with `build_trigger`, as a field or around a button of yours, and its list with `ThemedOverlay::mount`. A choice with the ID `UNSET` leaves the field without a value. | `agent-detail-models`, `project-settings-add-label`, `conversations-effort` |
| Tabs of a page | `page_tabs`, `page_tab`. Use `page_tabs_beside` where the row of the tabs has other content at its end. | `controls`, `instance-settings-tab-hover`, `instance-settings-tab-focus`, `task-walkthrough` |
| Tabs of the window | `rune_kit::shell::TabStrip`, in `src/ui/shell/tabs.rs` | `controls`, `tabs`, `tabs-pinned`, `tabs-many` |
| Menu | `rune_kit::Menu`. `build_trigger` wraps the button that opens it, and `ThemedOverlay::mount` shows it. If an item opens a page, use `mount_with_pages`, so that a middle click opens it in a tab behind. `MenuItemExt::chord` shows the key of an item. | `board-menu-lanes`, `loops-menu`, `task-menu-run` |
| Entry of a menu with an icon or an ID at its end, or that asks before it acts | `MenuRow`, with `Menu::custom` | `run-header-menu`, `run-header-menu-confirm` |
| Card beside what the pointer rests on | `mount_hover_card`. `HoverCards` in the state opens and closes it. | `run-header-card`, `sidebar-running-card` |
| Card with controls, which a press and the keyboard open too | `CardControl` | `task-merge-refused-run` |
| Menu of a row | `El::row_menu`, in `src/ui/components/row_menu.rs` | `tasks-row-menu`, `inbox-menu` |
| Filter, choice, or suggestion to press | `Pill::choice` | `controls`, `conversations-new` |
| Link to another site | `external_pill`, `item_mark_el` | `controls`, `task` |
| Return to the end of a transcript | `jump_pill`, `floating_pill` | `controls`, `run-long-output` |
| Text field | `rune_kit::TextInput`, `rune_kit::TextArea` | `controls` |
| Number field | `rune_kit::NumberField` | `controls`, `loops-drawer` |
| Filter of a list | `filter_field` | `controls`, `tasks` |
| Label, hint, and error of a field | `field_block`, `field_row`, `field_divider` | `controls`, `instance-settings` |
| Buttons of a dialog | `dialog_footer` | `controls` |
| State, count, tag, or name | `status_badge`, `count_pill`, `tone_pill`, `mono_chip`, `worker_pill`, `Pill` | `controls` |
| GitHub label | `project_label_chip`, `described_label_chip`, `github_label_chip`, `label_pill`. In a form that has many labels, `quiet_label_pill`. | `controls`, `board`, `project-settings` |
| State or capacity without a word | `state_dot`, `tone_dot`, `slot_bars` | `controls` |
| How much of a whole is done or used | `ProgressBar` | `controls`, `overview-stats`, `task-walkthrough` |
| The same, in a line of text or keys | `ProgressRing`. Give it a tooltip with the numbers. | `controls`, `conversations-context-low` |
| Wait for something that has no measure | `usine_mark_running_el`, beside the words that say what the app waits for | `controls`, `sidebar` |
| Mark of usine, a repository, or a provider | `usine_mark_el`, `repository_mark_el`, `brand_mark_el` | `sidebar`, `agent-detail` |
| Mark of the tool that a plugin connects to, such as GitHub | `plugin_mark_el` | `loops-flow-sources` |
| Keyboard shortcut | `keycaps`, `key_legend`, `with_shortcut_help` | `controls`, `task-palette` |
| Error, warning, or note | `Callout` | `controls` |
| Notice that disappears | `AppState::push_toast` | `controls` |
| Nothing to show | `empty_state` for a page, `compact_empty_state` in a card | `controls`, `board-empty`, `tasks-empty`, `conversations-empty` |
| Pending read | `loading_skeleton_panel`, `loading_skeleton_row` for a list | `controls`, `task-loading`, `run-drawer-loading` |
| Failed read | `read::project_error`, `read::task_error`, `read::conversation_error` | `task-failed` |
| Table | `data_table` | `controls`, `tasks` |
| Name and value | `fact_row` | `controls` |
| Card | `standard_card`, `nested_standard_card`, `titled_card`, `panel_card`, `surface_card` | `controls`, `overview` |
| Page, its heading, and its sections | `page_scroll`, `page_frame`, `page_header`, `section_heading` | `overview` |
| Screen before the app opens | `gate_screen`, `gate_card`, `gate_header`, `gate_target_row` | `boot`, `first-launch` |

Two checks keep one look for each control:

- Clippy rejects the kit's own version of these components in a view, such as `rune_kit::Checkbox` or `rune_kit::Progress`, and a menu that `ThemedOverlay::mount` doesn't show. `clippy.toml` lists them.
- `scripts/ci/rune-controls.mjs` rejects a view that sets the role `checkbox`, `menu`, `menuitem`, `option`, `progressbar`, `radio`, `radiogroup`, `switch`, `tab`, or `tablist` itself.

## Prerequisites

1. Build `@usine/server` from the repository root:

   ```bash
   pnpm install
   pnpm exec turbo run build --filter=@usine/server
   ```

2. Install [rustup](https://rustup.rs/). The repository's `rust-toolchain.toml` selects Rust, Clippy, and rustfmt.
3. Install the CI tools and fetch the locked dependencies from the repository root.

   ```bash
   cargo install --locked cargo-nextest@0.9.154 cargo-deny@0.22.3
   cargo fetch --locked --manifest-path apps/rune/Cargo.toml
   ```

The server build generates `packages/api/dist/contract.txt`. Cargo embeds the fingerprint so that one app can connect to different 0.x releases that share the same API. For remote instances, `pnpm exec turbo run build --filter=@usine/api` also generates this file. Without a fingerprint, the app requires an exact release match.

## Run

Launch against a specific instance directory (such as `../usine-sandbox`):

```bash
cargo run --release --manifest-path apps/rune/Cargo.toml -- /path/to/instance
```

Or run the compiled release binary directly:

```bash
./apps/rune/target/release/usine-rune /path/to/instance
```

### Command-line options

- `[instance-dir]` — Optional path to an existing or new `usine` instance directory. Defaults to the last opened folder or `~/usine`.
- `--port <port>` — Preferred loopback port (defaults to `17332`, falling back to a free loopback port).
- `--server-entry <path>` — Explicit path to `@usine/server/dist/main.js` (also configurable via `USINE_SERVER_ENTRY`).
- `--color-theme <theme>` — ID of the theme for this launch or headless render, such as `catppuccin-latte`.
- `--no-plugins` — Start without `init.js` and without plugins.
- `--plugin-dir <folder>` — Add one plugin folder for this launch.
- `--smoke-test` — Run a headless end-to-end check against a real local `@usine/server` process and print a JSON summary.

## Development and verification

```bash
# Static checks and unit + Rune Runtime interaction tests
cargo fmt --manifest-path apps/rune/Cargo.toml --all --check
cargo clippy --locked --manifest-path apps/rune/Cargo.toml --workspace --all-targets -- -D warnings
node scripts/ci/rune-core-dependencies.mjs
node scripts/ci/rust-file-size.mjs
node scripts/ci/rune-radii.mjs
node scripts/ci/rune-controls.mjs
node scripts/ci/rust-module-shape.mjs
cargo deny --manifest-path apps/rune/Cargo.toml --locked check licenses bans sources
cargo nextest run --locked --manifest-path apps/rune/Cargo.toml --workspace

# Render a headless screenshot of any registered scene (debug builds or --features tooling)
cargo run --manifest-path apps/rune/Cargo.toml -- --snap /tmp/overview.png --scene overview --size 1360x860

# Run live end-to-end server + SSE smoke test against a temporary essential instance
SMOKE_DIR=$(mktemp -d)
cargo run --manifest-path apps/rune/Cargo.toml -- --smoke-test "$SMOKE_DIR"
rm -rf "$SMOKE_DIR"
```

On macOS, `cargo test --locked --manifest-path apps/rune/Cargo.toml -p usine-rune --test macos_relaunch` runs the real update helper against a test app in a temporary folder, and checks that ten updates in a row each start the new version. A small window opens and closes during the test. The `rune-macos` CI job runs it on pull requests that change the updater.

## Packaging and releasing

On Windows, run `scripts/package-windows.ps1` and `scripts/test-windows-installer.ps1` with PowerShell 7.4 or later (`pwsh`). Pass the same `-Channel stable` or `-Channel next` to both scripts. Packaging creates an update ZIP and a per-user installer with Inno Setup 6.7.1. The `rune-windows` CI job installs a debug build, runs it against a separately staged server, verifies the Start menu shortcut and registry entries after an update, and checks that uninstall preserves user data. See [Windows signing and packaging](docs/releasing.md#windows-signing-and-packaging) for the x64 and Arm64 release jobs.

Build and validate a local ad-hoc macOS `.app` bundle with `scripts/bundle-macos.sh` and `scripts/validate-macos-app.sh`:

```bash
apps/rune/scripts/bundle-macos.sh \
  --binary apps/rune/target/release/usine-rune \
  --version 0.1.0 \
  --channel dev \
  --arch arm64 \
  --out-dir /tmp/usine-bundle \
  --ad-hoc

apps/rune/scripts/validate-macos-app.sh \
  --bundle /tmp/usine-bundle/Usine.app \
  --version 0.1.0 \
  --channel dev \
  --arch arm64 \
  --mode ad-hoc
```

See [docs/releasing.md](docs/releasing.md) for full CI release, code-signing, notarization, manifest, and Homebrew cask details.

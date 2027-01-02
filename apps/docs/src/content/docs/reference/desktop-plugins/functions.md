---
title: Desktop plugin functions
description: The functions that init.js and desktop plugins can call, and the types of what they take and return.
---

This page is generated from `contract.json`, `manifest.json`, and `ui.json` in `apps/rune/crates/plugin-contract`.

## `@usine/desktop`

### `definePlugin`

```ts wrap
definePlugin(plugin: Plugin): Plugin
```

Supplies the handlers of a plugin, one for each ID in its `plugin.json`. Export the result as the default export.

### `commands.run`

```ts wrap
commands.run(id: string, target?: string | null): Promise<RunResult>
```

Runs a command of the app. A plugin can run its own commands, and those that only open or arrange something. A script runs at most 32 commands in one frame. The `show` function of an entry and the function that draws a card, an inspector section, or a page can't call this.

### `data.overview`

```ts wrap
data.overview(): Overview | null
```

What the Overview page shows. Returns `null` until the app has read it.

### `data.projects`

```ts wrap
data.projects(): Project[]
```

The projects that the user can see.

### `data.onChange`

```ts wrap
data.onChange(view: DataView, fn: () => void): Remove
```

Calls `fn` after the data of `view` changes. A script has at most 64 listeners, with those of `app.onRoute`.

### `http.fetch`

```ts wrap
http.fetch(url: string, options?: FetchOptions): Promise<FetchResponse>
```

Sends a request to another service. Only `init.js` can call it. The promise resolves for every status, also 404 and 500, and rejects with an `HttpError` when the request is refused or fails. The address starts with `https://`, or with `http://` for a service on this computer, and can't be a usine instance. A request has 15 seconds with all its redirects, of which it follows at most 10. The address, the headers, and the body have at most 1 MiB together, with at most 1,000 headers, and the answer has at most 2 MiB. Four requests are in progress at the same time, and a script sends at most 60 in a minute. The `show` function of an entry and the function that draws a card, an inspector section, or a page can't call this.

### `state`

```ts wrap
state<T extends string | boolean>(key: string, initial: T): T extends string ? TextState : SwitchState
```

A value that the app keeps when you save the script. `initial` is a text, `true`, or `false`, and the value keeps that type. Within a script, the same key always gives the same value, and a later call ignores `initial`. What reads `value` while it draws is drawn again when the value changes. `renderRow` and `rowKey` can't read it, and a function that draws or shows can't change it. The value starts from `initial` again after a reload of the script, when the script is turned off or removed, when the app connects to another instance, and when the app restarts. A key has 1 to 200 characters. The app cuts a text after 10,000 characters. A script has at most 1,000 states.

### `toast`

```ts wrap
toast(text: string, options?: { tone?: Tone }): void
```

Shows a notice that starts with the plugin's name. The app cuts it after 200 characters. `tone` sets its icon and color. At most three show in ten seconds.

### `app.route`

```ts wrap
app.route(): Route
```

The page that is open.

### `app.onRoute`

```ts wrap
app.onRoute(fn: (route: Route) => void): Remove
```

Calls `fn` after another page opens. A script has at most 64 listeners, with those of `data.onChange`.

### `app.connection`

```ts wrap
app.connection(): Connection
```

The instance that the app is connected to.

### `format.relativeTime`

```ts wrap
format.relativeTime(time: string): string
```

An ISO 8601 time as an age, such as `5m ago`. A status bar entry, a sidebar section, a card, an inspector section, or a page that shows one stays current.

### `format.duration`

```ts wrap
format.duration(milliseconds: number): string
```

A duration, such as `1 h 4 min`.

### `format.number`

```ts wrap
format.number(value: number): string
```

A number with a separator between thousands, such as `12,500`.

## `@usine/desktop/ui`

The parts of a card, an inspector section, or a page, for the function that draws it.

### `row`

```ts wrap
row(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

Puts its children side by side.

### `col`

```ts wrap
col(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

Puts its children under one another.

### `box`

```ts wrap
box(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

A container that neither lines up nor stacks its children.

### `spacer`

```ts wrap
spacer(props?: BoxProps | null): View
```

Takes the room that is left in a `row` or a `col`.

### `text`

```ts wrap
text(content: string | number, props?: TextProps | null): View
```

A text in one style. The app cuts it after 200,000 characters.

### `rich`

```ts wrap
rich(parts: readonly (string | number | RichPart)[], props?: TextProps | null): View
```

A text whose parts look different.

### `each`

```ts wrap
each<T>(items: readonly T[], key: keyof T | ((item: T, index: number) => string | number), version: keyof T | ((item: T, index: number) => Version), draw: (item: T, index: number) => View): View[]
```

Draws a node for each item, and keeps the nodes whose `version` is the same. Use `virtualList` for more than 200 items.

### `virtualList`

```ts wrap
virtualList(props: ListProps): View
```

A list of any length, which draws only the rows on screen. A page that returns one keeps its header in place, and the list scrolls in the room below it, whatever its `h`, `maxH`, and `grow`.

### `icon`

```ts wrap
icon(name: Icon, props?: IconProps | null): View
```

An icon of the app.

### `pill`

```ts wrap
pill(label: string | number, props?: PillProps | null): View
```

A short label in a rounded frame.

### `status`

```ts wrap
status(state: RunState, props?: StatusProps | null): View
```

The pill that the app shows for the state of a run.

### `heading`

```ts wrap
heading(title: string, props?: HeadingProps | null, children?: readonly Child[]): View
```

A heading inside a card, an inspector section, or a page, with its children at the end of the line.

### `callout`

```ts wrap
callout(text: string, props?: CalloutProps | null, children?: readonly Child[]): View
```

A notice in a frame. Its children are the buttons.

### `empty`

```ts wrap
empty(message: string, props?: EmptyProps | null): View
```

The line that the app shows in place of an empty list.

### `button`

```ts wrap
button(label: string, props: ButtonProps): View
```

A button. The card, the section, or the page is drawn again right after a press.

### `iconButton`

```ts wrap
iconButton(icon: Icon, props: IconButtonProps): View
```

A button that shows only an icon.

### `link`

```ts wrap
link(label: string, props: LinkProps): View
```

A text to press, with either `href` or `onPress`.

### `table`

```ts wrap
table(props: TableProps): View
```

A table with a header row, as the app has them. It scrolls sideways when its columns need more width than it has, and up and down when it's higher than `h` or `maxH`. For more than 200 rows, use `virtualList`.

### `markdown`

```ts wrap
markdown(text: string, props?: MarkdownProps | null): View
```

A text in Markdown, drawn as the app draws the report of an agent. A link opens in the browser, or in the app when it leads to a page of the instance. HTML shows as text. The text scrolls when it's higher than `h` or `maxH`. The app cuts it after 200,000 characters.

### `code`

```ts wrap
code(text: string, props?: CodeProps | null): View
```

Lines of code with their numbers. They scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters.

### `diff`

```ts wrap
diff(patch: string, props?: DiffProps | null): View
```

The changes in a unified diff, such as the output of `git diff`. The names of the files set the colors of the code. A text without a hunk shows as `code`. The lines scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters.

### `meter`

```ts wrap
meter(props: MeterProps): View
```

How much of a whole is in use, such as the slots of a worker. Whole numbers up to a `max` of 24 show as one bar for each unit, and others as a single bar with the share filled.

### `sparkline`

```ts wrap
sparkline(values: readonly number[], props?: ChartProps | null): View
```

A line from the first number to the last, between the lowest and the highest. Without a number, it draws nothing. It has at most 500 values.

### `bars`

```ts wrap
bars(values: readonly number[], props?: ChartProps | null): View
```

A bar for each number, from zero to the highest. A number below zero counts as zero. Without a number, it draws nothing. It has at most 100 values.

### `elapsed`

```ts wrap
elapsed(since: number | string, props?: ElapsedProps | null): View
```

The time since `since`, such as `25s` or `1 h 4 min`. The app counts on without a call into the script. `since` is a number of milliseconds since 1970, such as `Date.now()`, or an ISO 8601 time, such as the `startedAt` of a run. A time in the future shows `0s`.

### `relativeTime`

```ts wrap
relativeTime(at: number | string, props?: RelativeTimeProps | null): View
```

The age of `at`, such as `5m ago`. The app keeps it current without a call into the script. From 30 days on, it's a date. `at` is a number of milliseconds since 1970 or an ISO 8601 time. A time in the future shows `just now`.

### `switch`

```ts wrap
switch(state: SwitchState, props: SwitchProps): View
```

A switch with its label, which shows and changes a value of `state`. The key of the state is also the key of the node. Two switches with the same state always show the same. The app leaves out a switch that has too many nodes around it. When one of them is a `table`, six more fit on a card, eight on a page, and one in an inspector section, in the cell and around the table together. This counts `row`, `col`, and `box` nodes. A `heading` counts as two of them, and a `callout` as three.

## `@usine/desktop/init`

For `init.js` only. A plugin declares its commands, entries, and pages in `plugin.json`.

### `addCommand`

```ts wrap
addCommand(command: InitCommand): Remove
```

Adds a command to the palette. The app puts `user.` before its ID. A script has at most 100 commands.

### `addEntry`

```ts wrap
addEntry<S extends SlotName>(slot: S, entry: InitEntries[S]): Remove
```

Adds an entry to a place of the window. The app puts `user.` before its ID. A script has at most 32 entries in each place.

### `addPage`

```ts wrap
addPage(page: InitPage): Remove
```

Adds a page to the app. The app puts `user.` before its ID, and `page.open:user.<id>` opens it. A script has at most 32 pages.

### `bindKey`

```ts wrap
bindKey(chord: string, command: string | null): Remove
```

Runs a command on a key chord, such as `mod+u`. `null` frees the chord.

## Globals

### `setTimeout`

```ts wrap
function setTimeout(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;
```

Calls `fn` once. A delay under 50 ms counts as 50 ms. A script has at most 100 timers.

### `clearTimeout`

```ts wrap
function clearTimeout(id: number | undefined): void;
```

Stops a timer of `setTimeout` before it runs.

### `setInterval`

```ts wrap
function setInterval(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;
```

Calls `fn` again and again. A delay under 50 ms counts as 50 ms. A script has at most 100 timers.

### `clearInterval`

```ts wrap
function clearInterval(id: number | undefined): void;
```

Stops a timer of `setInterval`.

### `task`

```ts wrap
const task: { spawn(fn: () => void): { cancel(): void }; defer(fn: () => void): { cancel(): void }; delay(seconds: number, fn: () => void): { cancel(): void }; wait(seconds: number): Promise<number>; cancel(task: { cancel(): void }): void };
```

Tasks on the app's frame clock. Times are in seconds.

### `console`

```ts wrap
const console: { log(...values: any[]): void; info(...values: any[]): void; warn(...values: any[]): void; error(...values: any[]): void; debug(...values: any[]): void; dir(value?: any): void; table(data?: any, columns?: string[]): void; trace(...values: any[]): void; assert(condition?: any, ...values: any[]): void; count(label?: string): void; time(label?: string): void; timeEnd(label?: string): void; group(...values: any[]): void; groupEnd(): void };
```

Writes to the log in **Desktop plugins**. The values after a first text replace its `%s`, `%d`, and `%o`.

## Types

### `Remove`

Removes what the call added.

```ts wrap
type Remove = () => void;
```

### `DataView`

```ts wrap
type DataView =
  | "overview"
  | "projects";
```

### `Tone`

A color that says how things are.

```ts wrap
type Tone =
  | "neutral"
  | "good"
  | "waiting"
  | "attention"
  | "bad";
```

### `Icon`

```ts wrap
type Icon =
  | "alert"
  | "archive"
  | "bell"
  | "board"
  | "book"
  | "chart"
  | "check"
  | "circle"
  | "clock"
  | "code"
  | "conversations"
  | "external"
  | "eye"
  | "folder"
  | "gear"
  | "git-branch"
  | "git-commit"
  | "history"
  | "info"
  | "issue"
  | "key"
  | "layers"
  | "link"
  | "loops"
  | "overview"
  | "pause"
  | "play"
  | "plug"
  | "pull-request"
  | "refresh"
  | "robot"
  | "search"
  | "server"
  | "shield"
  | "sparkles"
  | "tag"
  | "tasks"
  | "terminal"
  | "user"
  | "users";
```

### `SlotName`

A place of the window that scripts can add to.

```ts wrap
type SlotName =
  | "sidebar"
  | "status_bar"
  | "inspector.agent"
  | "inspector.worker"
  | "overview";
```

### `RunState`

```ts wrap
type RunState =
  | "pending"
  | "queued"
  | "waiting"
  | "running"
  | "awaiting_ci"
  | "succeeded"
  | "handed_off"
  | "failed"
  | "canceled"
  | "unknown";
```

### `NeedKind`

```ts wrap
type NeedKind =
  | "approval"
  | "background_wait"
  | "board_projection"
  | "check_runs_withheld"
  | "config_file"
  | "cycle_budget"
  | "effect_expansion_failure"
  | "effect_failure"
  | "github_access"
  | "github_access_check_failed"
  | "github_token"
  | "permission_request"
  | "pool_limit"
  | "provider_capacity"
  | "run_failure"
  | "source_failure"
  | "unconfigured_worker"
  | "unconfirmed_stop"
  | "unresponsive_worker"
  | "upgrade_drain"
  | "worker_gateway"
  | "worker_paused"
  | "worker_preflight"
  | "worker_quota"
  | "unknown";
```

### `StallReason`

```ts wrap
type StallReason =
  | "awaiting_approval"
  | "awaiting_poll"
  | "behind_run"
  | "closed_unchanged"
  | "configuration_held"
  | "cycle_budget_used_up"
  | "held_for_operator"
  | "loop_paused"
  | "queued_for_worker"
  | "run_failed"
  | "waiting_for_stop"
  | "waiting_for_upgrade"
  | "unknown";
```

### `TextState`

A text that the app keeps. `state` returns it.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `value` | `string` | Yes | The text. The next line of the script reads what you set. |

### `SwitchState`

A `true` or `false` that the app keeps. `state` returns it, and `ui.switch` shows it.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `value` | `boolean` | Yes | Whether it's on. The next line of the script reads what you set. |

### `RunResult`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `ran` | `boolean` | Yes | Whether the command ran. |
| `reason` | `string \| null` | Yes | Why the command didn't run. |

### `FetchOptions`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `method` | `string` | No | `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, or `DELETE`, in upper or lower case. `GET` unless set. |
| `headers` | `Record<string, string>` | No | The headers by name. They're left out after a redirect to another scheme, host, or port. `Host`, `Cookie`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Upgrade`, and the names that start with `Proxy-` or `X-Usine-` aren't allowed. |
| `body` | `string` | No | A text, such as the result of `JSON.stringify`. A `GET` or `HEAD` request can't have one. |

### `FetchResponse`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `status` | `number` | Yes | The status, such as `200`. |
| `ok` | `boolean` | Yes | Whether `status` is from 200 to 299. |
| `headers` | `Record<string, string>` | Yes | The headers by lowercase name, without `set-cookie`. One that came several times has `, ` between its values. |
| `text` | `string` | Yes | The body, read as UTF-8. |
| `json` | `() => unknown` | Yes | Reads the body as JSON. Throws a `SyntaxError` when it isn't. Check the value before you read its fields, because the service decides what it is. |

### `HttpError`

The `Error` with the name `HttpError` that `http.fetch` rejects with.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `code` | `HttpErrorCode` | Yes | Why the request was refused or failed. |
| `message` | `string` | Yes | The reason in words, without the path, the query, and the headers. |

### `HttpErrorCode`

Why `http.fetch` failed.

```ts wrap
type HttpErrorCode =
  | "not_allowed"
  | "invalid_request"
  | "header_not_allowed"
  | "request_too_large"
  | "too_many_requests"
  | "not_secure"
  | "instance_not_allowed"
  | "too_many_redirects"
  | "timeout"
  | "response_too_large"
  | "connection_failed";
```

### `Item`

An issue or a pull request.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `number` | `number` | Yes | The number of the issue or pull request. |
| `title` | `string` | Yes | Its title. |
| `url` | `string` | Yes | Its address on GitHub. |

### `Need`

Something that waits for the operator.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Tells the need from the others. |
| `kind` | `NeedKind` | Yes | What kind of problem or decision it is. |
| `title` | `string` | Yes | The heading that the app shows for it. |
| `summary` | `string` | Yes | What happened, in a sentence. |
| `projects` | `string[]` | Yes | The IDs of the affected projects. |
| `runId` | `string \| null` | Yes | The ID of its run. `null` when it isn't about one run. |

### `Run`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | The run's ID, as in the target of `run.open`. |
| `loop` | `string` | Yes | The name of the loop that opened the run. |
| `agent` | `string` | Yes | The name of the agent that does the work. |
| `repository` | `string` | Yes | The repository, as `owner/name`. |
| `project` | `string \| null` | Yes | The ID of the project that has the repository. `null` when the app lists no such project. |
| `state` | `RunState` | Yes | How far the run is, or how it ended. |
| `startedAt` | `string` | Yes | When it opened, as an ISO 8601 time. |
| `endedAt` | `string \| null` | Yes | When it closed, as an ISO 8601 time. `null` while it's open. |
| `item` | `Item \| null` | Yes | The issue or pull request that the run is for. `null` when the run has none. |

### `Stalled`

An item that doesn't move.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `loop` | `string` | Yes | The name of the loop that matches the item. |
| `repository` | `string` | Yes | The repository, as `owner/name`. |
| `reason` | `StallReason` | Yes | Why the item doesn't move. |
| `item` | `Item \| null` | Yes | The issue or pull request. |

### `Worker`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | The name of the worker. |
| `used` | `number` | Yes | The number of slots in use. |
| `capacity` | `number` | Yes | The number of slots that the worker has. |
| `paused` | `boolean` | Yes | Whether the worker is paused. |
| `preflightAt` | `string \| null` | Yes | When the last preflight checked the worker, as an ISO 8601 time. `null` without one. |

### `Overview`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `needs` | `Need[]` | Yes | What waits for the operator. |
| `running` | `Run[]` | Yes | The runs with an agent at work. |
| `recentRuns` | `Run[]` | Yes | The runs that closed most recently. |
| `stalled` | `Stalled[]` | Yes | The items that don't move. |
| `workers` | `Worker[]` | Yes | The workers of the instance. |

### `Project`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | The ID of the project. |
| `name` | `string` | Yes | The name that the app shows. |
| `repositories` | `string[]` | Yes | Each as `owner/name`. |

### `Route`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `page` | `string` | Yes | The name of the page, such as `overview`, or `run` for the page of one run. |
| `project` | `string \| null` | Yes | The ID of the project that the page is in. `null` for a page outside a project. |

### `Connection`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | The host of a remote instance, or the name of the folder of a local one. |
| `url` | `string \| null` | Yes | The address of the instance. `null` while the app has none. |

### `Meter`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `used` | `number` | Yes | How many units are in use, a whole number. |
| `capacity` | `number` | Yes | How many units there are, a whole number. |

### `StatusItem`

What a status bar entry shows. `icon`, `dot`, and `meter` go before the text, and one item shows one of them.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | `string` | Yes | One line, cut after 60 characters. |
| `detail` | `string` | No | Muted text after the item's own. |
| `icon` | `Icon` | No | The icon before the text. |
| `dot` | `boolean` | No | A dot in the color of `tone`. |
| `meter` | `Meter` | No | One bar for each unit of a small capacity. |
| `tone` | `Tone` | No | The color of the entry. `neutral` unless set. |
| `label` | `string` | No | What assistive technology reads in place of the text. |
| `tooltip` | `string` | No | The text that shows while the pointer is over the entry. |
| `command` | `string` | No | The command that a press runs. |
| `target` | `string` | No | What the command acts on. |

### `Rows`

What a section of the sidebar shows.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | No | Replaces the heading of the section. |
| `items` | `readonly RowsItem[]` | Yes | At most 500. The section shows 50 before **Show more**. |

### `RowsItem`

One row. It shows either `detail` or `count` at its end.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `label` | `string` | Yes | One line. The app cuts what doesn't fit. |
| `icon` | `Icon` | No | The icon before the text. |
| `detail` | `string` | No | A short muted text. |
| `count` | `number` | No | A whole number, which goes before `detail`. |
| `command` | `string` | No | The command that a press runs. The row is highlighted while the page that it opens is on screen. |
| `target` | `string` | No | What the command acts on. |

### `ShownAgent`

What the page on screen shows, for a section in the inspector of an agent.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `{ id: string }` | Yes | `id` is the name of the agent, as in `agent` of a `Run`. |

### `ShownWorker`

What the page on screen shows, for a section in the inspector of a worker.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `worker` | `{ id: string }` | Yes | `id` is the name of the worker, as in `name` of a `Worker`. |

### `Plugin`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `commands` | `Record<string, () => unknown>` | No | The function of each command in `plugin.json`, under the command's ID. |
| `slots` | `{ sidebar?: Record<string, () => Rows \| null \| undefined>; status_bar?: Record<string, () => StatusItem \| null \| undefined>; "inspector.agent"?: Record<string, (shown: ShownAgent) => View \| null \| undefined>; "inspector.worker"?: Record<string, (shown: ShownWorker) => View \| null \| undefined>; overview?: Record<string, () => View \| null \| undefined> }` | No | The function of each entry in `plugin.json`, under its slot and its ID. |
| `pages` | `Record<string, () => View \| null \| undefined>` | No | The function that draws each page in `plugin.json`, under the page's ID. |

### `InitCommand`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | What the palette shows. |
| `key` | `string` | No | A key chord, such as `mod+shift+u`. |
| `run` | `() => unknown` | Yes | Runs when the user picks the command or presses its key. |

### `InitEntry`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `position` | `number` | No | The app's own entries are at 10, 20, 30, 40, 50, and 70. |
| `show` | `() => StatusItem \| null \| undefined` | Yes | Returns `null` to show nothing. |

### `InitSection`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | The heading over the items. |
| `position` | `number` | No | The app's own entries are at 10, 20, 30, 40, 50, 60, and 70. |
| `show` | `() => Rows \| null \| undefined` | Yes | Returns `null` to show nothing, not even the heading. |

### `InitCard`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | The heading over the card. |
| `position` | `number` | No | The app's own sections are at 10, 20, 30, 40, 50, 60, and 70. |
| `draw` | `() => View \| null \| undefined` | Yes | Draws the card under its heading. Returns `null` to show nothing, not even the heading. |

### `InitAgentSection`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | The heading of the section. |
| `position` | `number` | No | The app's own sections are at 5, 10, 20, 90, and 100. |
| `draw` | `(shown: ShownAgent) => View \| null \| undefined` | Yes | Draws the section under its heading. Returns `null` to show nothing, not even the heading. |

### `InitWorkerSection`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | The heading of the section. |
| `position` | `number` | No | The app's own sections are at 10, 20, 90, and 100. |
| `draw` | `(shown: ShownWorker) => View \| null \| undefined` | Yes | Draws the section under its heading. Returns `null` to show nothing, not even the heading. |

### `InitPage`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, and hyphens. |
| `title` | `string` | Yes | The heading of the page. |
| `icon` | `Icon` | Yes | The icon in the palette and on the tab. |
| `draw` | `() => View \| null \| undefined` | Yes | Draws the page under its heading, while the page is on screen. |

### `InitEntries`

What each place takes.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `sidebar` | `InitSection` | Yes | A section of the sidebar. |
| `status_bar` | `InitEntry` | Yes | An entry of the status bar. |
| `inspector.agent` | `InitAgentSection` | Yes | A section in the inspector of an agent. |
| `inspector.worker` | `InitWorkerSection` | Yes | A section in the inspector of a worker. |
| `overview` | `InitCard` | Yes | A card on the Overview page. |

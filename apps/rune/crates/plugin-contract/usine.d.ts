// What scripts of the usine desktop app can import.
// Generated from contract.json, manifest.json, and ui.json of usine-rune-plugin-contract.

/** Calls `fn` once. A delay under 50 ms counts as 50 ms. A script has at most 100 timers. */
declare function setTimeout(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;

/** Stops a timer of `setTimeout` before it runs. */
declare function clearTimeout(id: number | undefined): void;

/** Calls `fn` again and again. A delay under 50 ms counts as 50 ms. A script has at most 100 timers. */
declare function setInterval(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;

/** Stops a timer of `setInterval`. */
declare function clearInterval(id: number | undefined): void;

/** Tasks on the app's frame clock. Times are in seconds. */
declare const task: { spawn(fn: () => void): { cancel(): void }; defer(fn: () => void): { cancel(): void }; delay(seconds: number, fn: () => void): { cancel(): void }; wait(seconds: number): Promise<number>; cancel(task: { cancel(): void }): void };

/** Writes to the log in **Desktop plugins**. The values after a first text replace its `%s`, `%d`, and `%o`. */
declare const console: { log(...values: any[]): void; info(...values: any[]): void; warn(...values: any[]): void; error(...values: any[]): void; debug(...values: any[]): void; dir(value?: any): void; table(data?: any, columns?: string[]): void; trace(...values: any[]): void; assert(condition?: any, ...values: any[]): void; count(label?: string): void; time(label?: string): void; timeEnd(label?: string): void; group(...values: any[]): void; groupEnd(): void };

declare module "@usine/desktop" {
  /** Removes what the call added. */
  export type Remove = () => void;

  export type DataView =
    | "overview"
    | "projects";

  /** A color that says how things are. */
  export type Tone =
    | "neutral"
    | "good"
    | "waiting"
    | "attention"
    | "bad";

  export type Icon =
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

  /** A place of the window that scripts can add to. */
  export type SlotName =
    | "sidebar"
    | "status_bar"
    | "inspector.agent"
    | "inspector.worker"
    | "overview";

  export type RunState =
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

  export type NeedKind =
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

  export type StallReason =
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

  export interface RunResult {
    /** Whether the command ran. */
    ran: boolean;
    /** Why the command didn't run. */
    reason: string | null;
  }

  /** An issue or a pull request. */
  export interface Item {
    /** The number of the issue or pull request. */
    number: number;
    /** Its title. */
    title: string;
    /** Its address on GitHub. */
    url: string;
  }

  /** Something that waits for the operator. */
  export interface Need {
    /** Tells the need from the others. */
    id: string;
    /** What kind of problem or decision it is. */
    kind: NeedKind;
    /** The heading that the app shows for it. */
    title: string;
    /** What happened, in a sentence. */
    summary: string;
    /** The IDs of the affected projects. */
    projects: string[];
    /** The ID of its run. `null` when it isn't about one run. */
    runId: string | null;
  }

  export interface Run {
    /** The run's ID, as in the target of `run.open`. */
    id: string;
    /** The name of the loop that opened the run. */
    loop: string;
    /** The name of the agent that does the work. */
    agent: string;
    /** The repository, as `owner/name`. */
    repository: string;
    /** The ID of the project that has the repository. `null` when the app lists no such project. */
    project: string | null;
    /** How far the run is, or how it ended. */
    state: RunState;
    /** When it opened, as an ISO 8601 time. */
    startedAt: string;
    /** When it closed, as an ISO 8601 time. `null` while it's open. */
    endedAt: string | null;
    /** The issue or pull request that the run is for. `null` when the run has none. */
    item: Item | null;
  }

  /** An item that doesn't move. */
  export interface Stalled {
    /** The name of the loop that matches the item. */
    loop: string;
    /** The repository, as `owner/name`. */
    repository: string;
    /** Why the item doesn't move. */
    reason: StallReason;
    /** The issue or pull request. */
    item: Item | null;
  }

  export interface Worker {
    /** The name of the worker. */
    name: string;
    /** The number of slots in use. */
    used: number;
    /** The number of slots that the worker has. */
    capacity: number;
    /** Whether the worker is paused. */
    paused: boolean;
  }

  export interface Overview {
    /** What waits for the operator. */
    needs: Need[];
    /** The runs with an agent at work. */
    running: Run[];
    /** The runs that closed most recently. */
    recentRuns: Run[];
    /** The items that don't move. */
    stalled: Stalled[];
    /** The workers of the instance. */
    workers: Worker[];
  }

  export interface Project {
    /** The ID of the project. */
    id: string;
    /** The name that the app shows. */
    name: string;
    /** Each as `owner/name`. */
    repositories: string[];
  }

  export interface Route {
    /** The name of the page, such as `overview`, or `run` for the page of one run. */
    page: string;
    /** The ID of the project that the page is in. `null` for a page outside a project. */
    project: string | null;
  }

  export interface Connection {
    /** The host of a remote instance, or the name of the folder of a local one. */
    name: string;
    /** The address of the instance. `null` while the app has none. */
    url: string | null;
  }

  export interface Meter {
    /** How many units are in use, a whole number. */
    used: number;
    /** How many units there are, a whole number. */
    capacity: number;
  }

  /** What a status bar entry shows. `icon`, `dot`, and `meter` go before the text, and one item shows one of them. */
  export interface StatusItem {
    /** One line, cut after 60 characters. */
    text: string;
    /** Muted text after the item's own. */
    detail?: string;
    /** The icon before the text. */
    icon?: Icon;
    /** A dot in the color of `tone`. */
    dot?: boolean;
    /** One bar for each unit of a small capacity. */
    meter?: Meter;
    /** The color of the entry. `neutral` unless set. */
    tone?: Tone;
    /** What assistive technology reads in place of the text. */
    label?: string;
    /** The text that shows while the pointer is over the entry. */
    tooltip?: string;
    /** The command that a press runs. */
    command?: string;
    /** What the command acts on. */
    target?: string;
  }

  /** What a section of the sidebar shows. */
  export interface Rows {
    /** Replaces the heading of the section. */
    title?: string;
    /** At most 500. The section shows 50 before **Show more**. */
    items: readonly RowsItem[];
  }

  /** One row. It shows either `detail` or `count` at its end. */
  export interface RowsItem {
    /** One line. The app cuts what doesn't fit. */
    label: string;
    /** The icon before the text. */
    icon?: Icon;
    /** A short muted text. */
    detail?: string;
    /** A whole number, which goes before `detail`. */
    count?: number;
    /** The command that a press runs. The row is highlighted while the page that it opens is on screen. */
    command?: string;
    /** What the command acts on. */
    target?: string;
  }

  /** What the page on screen shows, for a section in the inspector of an agent. */
  export interface ShownAgent {
    /** `id` is the name of the agent, as in `agent` of a `Run`. */
    agent: { id: string };
  }

  /** What the page on screen shows, for a section in the inspector of a worker. */
  export interface ShownWorker {
    /** `id` is the name of the worker, as in `name` of a `Worker`. */
    worker: { id: string };
  }

  export interface Plugin {
    /** The function of each command in `plugin.json`, under the command's ID. */
    commands?: Record<string, () => unknown>;
    /** The function of each entry in `plugin.json`, under its slot and its ID. */
    slots?: { sidebar?: Record<string, () => Rows | null | undefined>; status_bar?: Record<string, () => StatusItem | null | undefined>; "inspector.agent"?: Record<string, (shown: ShownAgent) => View | null | undefined>; "inspector.worker"?: Record<string, (shown: ShownWorker) => View | null | undefined>; overview?: Record<string, () => View | null | undefined> };
    /** The function that draws each page in `plugin.json`, under the page's ID. */
    pages?: Record<string, () => View | null | undefined>;
  }

  export interface InitCommand {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** What the palette shows. */
    title: string;
    /** A key chord, such as `mod+shift+u`. */
    key?: string;
    /** Runs when the user picks the command or presses its key. */
    run: () => unknown;
  }

  export interface InitEntry {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The app's own entries are at 10, 20, 30, 40, 50, and 70. */
    position?: number;
    /** Returns `null` to show nothing. */
    show: () => StatusItem | null | undefined;
  }

  export interface InitSection {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The heading over the items. */
    title: string;
    /** The app's own entries are at 10, 20, 30, 40, 50, 60, and 70. */
    position?: number;
    /** Returns `null` to show nothing, not even the heading. */
    show: () => Rows | null | undefined;
  }

  export interface InitCard {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The heading over the card. */
    title: string;
    /** The app's own sections are at 10, 20, 30, 40, 50, 60, and 70. */
    position?: number;
    /** Draws the card under its heading. Returns `null` to show nothing, not even the heading. */
    draw: () => View | null | undefined;
  }

  export interface InitAgentSection {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The heading of the section. */
    title: string;
    /** The app's own sections are at 5, 10, 20, 90, and 100. */
    position?: number;
    /** Draws the section under its heading. Returns `null` to show nothing, not even the heading. */
    draw: (shown: ShownAgent) => View | null | undefined;
  }

  export interface InitWorkerSection {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The heading of the section. */
    title: string;
    /** The app's own sections are at 10, 20, 90, and 100. */
    position?: number;
    /** Draws the section under its heading. Returns `null` to show nothing, not even the heading. */
    draw: (shown: ShownWorker) => View | null | undefined;
  }

  export interface InitPage {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    /** The heading of the page. */
    title: string;
    /** The icon in the palette and on the tab. */
    icon: Icon;
    /** Draws the page under its heading, while the page is on screen. */
    draw: () => View | null | undefined;
  }

  /** What each place takes. */
  export interface InitEntries {
    /** A section of the sidebar. */
    sidebar: InitSection;
    /** An entry of the status bar. */
    status_bar: InitEntry;
    /** A section in the inspector of an agent. */
    "inspector.agent": InitAgentSection;
    /** A section in the inspector of a worker. */
    "inspector.worker": InitWorkerSection;
    /** A card on the Overview page. */
    overview: InitCard;
  }

  /** A node, which the functions of `@usine/desktop/ui` return while a card, an inspector section, or a page is drawn. */
  export type View = { readonly __view: never };

  export type Child = View | null | undefined | boolean | readonly Child[];

  /** What a row shows. The app draws the row again when this changes. */
  export type Version = string | number | boolean | null | undefined | readonly Version[];

  /** Points, all the room of the container, or a share of it. */
  export type Size = number | "full" | `${number}%`;

  /** A color of the theme that the user chose. */
  export type Color =
    | "sunken"
    | "panel"
    | "canvas"
    | "surface"
    | "surface-hover"
    | "surface-active"
    | "text"
    | "text-secondary"
    | "text-muted"
    | "text-faint"
    | "ink-on-accent"
    | "accent"
    | "info"
    | "run-active"
    | "run-waiting"
    | "needs-you"
    | "run-failed"
    | "run-succeeded"
    | "run-canceled"
    | "warning"
    | "border-subtle"
    | "border-input"
    | "border-strong"
    | "border-overlay"
    | "hover-subtle"
    | "hover-strong"
    | "overlay-scrim"
    | "shadow"
    | "note-fill"
    | "brand-tile-bg"
    | "chart-series-1"
    | "chart-series-2"
    | "chart-series-3"
    | "chart-series-4"
    | "chart-series-5"
    | "chart-series-6";

  /** A text style of the app. */
  export type TextStyle =
    | "heading-xl"
    | "heading-lg"
    | "document"
    | "body"
    | "body-medium"
    | "body-sm"
    | "ui"
    | "ui-medium"
    | "small"
    | "small-medium"
    | "mono-md"
    | "mono-sm"
    | "mono-table"
    | "tabular-sm"
    | "tabular-ui";

  /** What a node is to assistive technology. */
  export type Role =
    | "alert"
    | "article"
    | "blockquote"
    | "button"
    | "cell"
    | "code"
    | "columnheader"
    | "figure"
    | "grid"
    | "gridcell"
    | "group"
    | "heading"
    | "image"
    | "link"
    | "list"
    | "listitem"
    | "note"
    | "paragraph"
    | "region"
    | "row"
    | "rowheader"
    | "separator"
    | "status"
    | "table"
    | "text";

  export interface BoxProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
    /** The room inside the node: on every side, or on the sides that `px`, `py`, `pt`, `pr`, `pb`, and `pl` name. */
    pad?: number;
    /** The room on the left and on the right. */
    px?: number;
    /** The room at the top and at the bottom. */
    py?: number;
    /** The room at the top. */
    pt?: number;
    /** The room on the right. */
    pr?: number;
    /** The room at the bottom. */
    pb?: number;
    /** The room on the left. */
    pl?: number;
    /** The room between the children. */
    gap?: number;
    /** Places the children across the container. */
    align?: "start" | "center" | "end" | "stretch";
    /** Places the children along the container. */
    justify?: "start" | "center" | "end" | "between";
    /** Centers the children both ways. */
    center?: boolean;
    /** Continues on another line when the children don't fit. */
    wrap?: boolean;
    /** Lays the children out in this many columns of the same width. */
    cols?: number;
    /** The color of the background. */
    fill?: Color;
    /** The fill under the pointer. The app applies it without the script. */
    hover?: Color;
    /** The fill during a press. */
    press?: Color;
    /** The color of the border. */
    border?: Color;
    /** The width of the border, in points. 1 unless set. */
    borderWidth?: number;
    /** The radius of the corners, in points. */
    radius?: number;
    /** Cuts off what doesn't fit. */
    clip?: boolean;
    /** From 0 for invisible to 1 for solid. */
    opacity?: number;
    /** Has the nodes inside answer to the pointer together. */
    hoverGroup?: boolean;
    /** Shows the node only while the pointer is over the nearest `hoverGroup`. */
    revealOnHover?: boolean;
    /** Lets the user scroll to what doesn't fit in the width. */
    scrollX?: boolean;
    /** Lets the user scroll to what doesn't fit in the height. */
    scrollY?: boolean;
    /** Makes the container a button. Give it a `label` unless it has text. */
    onPress?: () => unknown;
    /** Ignores presses. */
    disabled?: boolean;
    /** The shape of the pointer over the container. */
    cursor?: "default" | "pointer";
    /** What the node is to assistive technology. */
    role?: Role;
    /** What assistive technology reads. */
    label?: string;
    /** The tooltip. */
    help?: string;
  }

  export interface TextProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** `body-sm` unless set, as in the app's own rows. */
    style?: TextStyle;
    /** The color of the text. */
    color?: Color;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
    /** Continues on another line when the text doesn't fit. */
    wrap?: boolean;
    /** Ends the text with an ellipsis when it doesn't fit. */
    truncate?: boolean;
    /** The largest number of lines that the text takes. */
    maxLines?: number;
    /** Places the lines in the width of the node. */
    textAlign?: "start" | "center" | "end";
    /** Lets the user select the text. */
    selectable?: boolean;
    /** From 0 for invisible to 1 for solid. */
    opacity?: number;
    /** The color while the pointer is over the nearest `hoverGroup`. */
    hoverGroupColor?: Color;
    /** Shows the node only while the pointer is over the nearest `hoverGroup`. */
    revealOnHover?: boolean;
    /** What the node is to assistive technology. */
    role?: Role;
    /** What assistive technology reads. */
    label?: string;
    /** The tooltip. */
    help?: string;
  }

  /** Part of a text with a look of its own. */
  export interface RichPart {
    /** What the part says. */
    text: string | number;
    /** The color of the part. */
    color?: Color;
    /** Makes the part bold. */
    bold?: boolean;
    /** Makes the part italic. */
    italic?: boolean;
    /** Draws a line under the part. */
    underline?: boolean;
    /** Draws a line through the part. */
    strike?: boolean;
    /** Uses the font for code. */
    mono?: boolean;
  }

  /** A list that draws only the rows on screen. With `h`, `maxH`, or `grow`, it scrolls by itself. */
  export interface ListProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The number of rows. */
    count: number;
    /** The height of a row before it was drawn. */
    estimatedRowHeight?: number;
    /** Draws one row, after the card, the section, or the page itself. Read data before the list, because `data` can't be read here. */
    renderRow: (index: number) => View | null;
    /** Tells a row from the others when they change places. */
    rowKey?: (index: number) => string | number;
    /** Draws the rows again when it changes. New data and code of the script that ran do so without it. */
    version?: Version;
    /** The version of each row, so that only the rows that changed are drawn again. */
    rowVersions?: readonly Version[];
    /** Scrolls to this row when the number changes. The first row is 0. */
    scrollToIndex?: number;
    /** The room between the rows. */
    gap?: number;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
    /** What the node is to assistive technology. */
    role?: Role;
    /** What assistive technology reads. */
    label?: string;
  }

  export interface IconProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** 14 unless set. */
    size?: number;
    /** `text-muted` unless set. */
    color?: Color;
    /** What assistive technology reads. Without it, the icon is decoration. */
    label?: string;
    /** The tooltip. */
    help?: string;
  }

  export interface PillProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The color of the pill. */
    tone?: Tone;
    /** The icon before the label. */
    icon?: Icon;
    /** Makes the pill smaller. */
    compact?: boolean;
    /** For an identifier or a path. */
    code?: boolean;
    /** The tooltip. */
    help?: string;
  }

  export interface StatusProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** Text in place of the state's own. */
    label?: string;
    /** The tooltip. */
    help?: string;
  }

  export interface HeadingProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** A whole number in a pill after the title. */
    count?: number;
  }

  export interface CalloutProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** A heading over the text. */
    title?: string;
    /** The color of the notice. `neutral` unless set. */
    tone?: Tone;
  }

  export interface EmptyProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
  }

  export interface ButtonProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** Runs when the user presses the button. */
    onPress: () => unknown;
    /** The icon before the label. */
    icon?: Icon;
    /** `neutral` unless set. */
    variant?: ButtonVariant;
    /** `regular` unless set. */
    size?: "small" | "regular";
    /** Shows the button as unavailable, and ignores presses. */
    disabled?: boolean;
    /** The tooltip. */
    help?: string;
  }

  export type ButtonVariant =
    | "neutral"
    | "primary"
    | "ghost"
    | "danger";

  export interface IconButtonProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** What assistive technology reads, and the tooltip. */
    label: string;
    /** Runs when the user presses the button. */
    onPress: () => unknown;
    /** `ghost` unless set. */
    variant?: ButtonVariant;
    /** `regular` unless set. */
    size?: "small" | "regular";
    /** Shows the button as unavailable, and ignores presses. */
    disabled?: boolean;
  }

  export interface LinkProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** An `http` or `https` address, which opens in the browser. */
    href?: string;
    /** Runs in place of `href`. */
    onPress?: () => unknown;
    /** The icon before the label. */
    icon?: Icon;
    /** The tooltip. */
    help?: string;
  }

  export interface TableProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The columns, from left to right. */
    columns: readonly TableColumn[];
    /** The rows, from top to bottom. */
    rows: readonly TableRow[];
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
  }

  /** A column of a `table`. Without `w` and `grow`, it shares the room that is left equally with the other columns that grow. */
  export interface TableColumn {
    /** The text in the header row. */
    title: string;
    /** The width, in points. With `grow`, the smallest width, which is 96 unless set. */
    w?: number;
    /** The share of the room that the other columns leave. */
    grow?: number;
    /** Places the title and the cells in the width of the column. `start` unless set. */
    align?: "start" | "center" | "end";
  }

  /** A row of a `table`. */
  export interface TableRow {
    /** A cell for each column, from left to right. A row can have fewer cells than columns, but not more. */
    cells: readonly TableCell[];
    /** Makes the row a button, which the app highlights under the pointer. */
    onPress?: () => unknown;
  }

  /** A text, which ends with an ellipsis when it doesn't fit, or a node. `null`, `undefined`, and `false` leave the cell empty. */
  export type TableCell = string | number | View | null | undefined | false;

  export interface MarkdownProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
  }

  export interface CodeProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The language that colors the code, such as `rust`, `ts`, or `json`. Without it, or with one that the app doesn't know, the code has one color. */
    language?: string;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
  }

  export interface DiffProps {
    /** Tells this node from its siblings when they change places. */
    key?: string | number;
    /** The width. */
    w?: Size;
    /** The height. */
    h?: Size;
    /** The smallest width, in points. */
    minW?: number;
    /** The smallest height, in points. */
    minH?: number;
    /** The largest width, in points. */
    maxW?: number;
    /** The largest height, in points. */
    maxH?: number;
    /** The share of the room that is left in the container. */
    grow?: number;
    /** Lets the node get narrower than its content. */
    shrink?: boolean;
    /** The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. */
    m?: number;
    /** The room on the left and on the right. */
    mx?: number;
    /** The room at the top and at the bottom. */
    my?: number;
    /** The room at the top. */
    mt?: number;
    /** The room on the right. */
    mr?: number;
    /** The room at the bottom. */
    mb?: number;
    /** The room on the left. */
    ml?: number;
  }

  /** Supplies the handlers of a plugin, one for each ID in its `plugin.json`. Export the result as the default export. */
  export function definePlugin(plugin: Plugin): Plugin;
  export const commands: {
    /** Runs a command of the app. A plugin can run its own commands, and those that only open or arrange something. A script runs at most 32 commands in one frame. The `show` function of an entry and the function that draws a card, an inspector section, or a page can't call this. */
    run(id: string, target?: string | null): Promise<RunResult>;
  };
  export const data: {
    /** What the Overview page shows. Returns `null` until the app has read it. */
    overview(): Overview | null;
    /** The projects that the user can see. */
    projects(): Project[];
    /** Calls `fn` after the data of `view` changes. A script has at most 64 listeners, with those of `app.onRoute`. */
    onChange(view: DataView, fn: () => void): Remove;
  };
  /** Shows a notice that starts with the plugin's name. The app cuts it after 200 characters. `tone` sets its icon and color. At most three show in ten seconds. */
  export function toast(text: string, options?: { tone?: Tone }): void;
  export const app: {
    /** The page that is open. */
    route(): Route;
    /** Calls `fn` after another page opens. A script has at most 64 listeners, with those of `data.onChange`. */
    onRoute(fn: (route: Route) => void): Remove;
    /** The instance that the app is connected to. */
    connection(): Connection;
  };
  export const format: {
    /** An ISO 8601 time as an age, such as `5m ago`. A status bar entry, a sidebar section, a card, an inspector section, or a page that shows one stays current. */
    relativeTime(time: string): string;
    /** A duration, such as `1 h 4 min`. */
    duration(milliseconds: number): string;
    /** A number with a separator between thousands, such as `12,500`. */
    number(value: number): string;
  };
}

/** The parts of a card, an inspector section, or a page, for the function that draws it. */
declare module "@usine/desktop/ui" {
  import type { Icon, RunState, View, Child, Version, BoxProps, TextProps, RichPart, ListProps, IconProps, PillProps, StatusProps, HeadingProps, CalloutProps, EmptyProps, ButtonProps, IconButtonProps, LinkProps, TableProps, MarkdownProps, CodeProps, DiffProps } from "@usine/desktop";

  /** Puts its children side by side. */
  export function row(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View;
  /** Puts its children under one another. */
  export function col(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View;
  /** A container that neither lines up nor stacks its children. */
  export function box(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View;
  /** Takes the room that is left in a `row` or a `col`. */
  export function spacer(props?: BoxProps | null): View;
  /** A text in one style. The app cuts it after 200,000 characters. */
  export function text(content: string | number, props?: TextProps | null): View;
  /** A text whose parts look different. */
  export function rich(parts: readonly (string | number | RichPart)[], props?: TextProps | null): View;
  /** Draws a node for each item, and keeps the nodes whose `version` is the same. Use `virtualList` for more than 200 items. */
  export function each<T>(items: readonly T[], key: keyof T | ((item: T, index: number) => string | number), version: keyof T | ((item: T, index: number) => Version), draw: (item: T, index: number) => View): View[];
  /** A list of any length, which draws only the rows on screen. A page that returns one keeps its header in place, and the list scrolls in the room below it, whatever its `h`, `maxH`, and `grow`. */
  export function virtualList(props: ListProps): View;
  /** An icon of the app. */
  export function icon(name: Icon, props?: IconProps | null): View;
  /** A short label in a rounded frame. */
  export function pill(label: string | number, props?: PillProps | null): View;
  /** The pill that the app shows for the state of a run. */
  export function status(state: RunState, props?: StatusProps | null): View;
  /** A heading inside a card, an inspector section, or a page, with its children at the end of the line. */
  export function heading(title: string, props?: HeadingProps | null, children?: readonly Child[]): View;
  /** A notice in a frame. Its children are the buttons. */
  export function callout(text: string, props?: CalloutProps | null, children?: readonly Child[]): View;
  /** The line that the app shows in place of an empty list. */
  export function empty(message: string, props?: EmptyProps | null): View;
  /** A button. The card, the section, or the page is drawn again right after a press. */
  export function button(label: string, props: ButtonProps): View;
  /** A button that shows only an icon. */
  export function iconButton(icon: Icon, props: IconButtonProps): View;
  /** A text to press, with either `href` or `onPress`. */
  export function link(label: string, props: LinkProps): View;
  /** A table with a header row, as the app has them. It scrolls sideways when its columns need more width than it has, and up and down when it's higher than `h` or `maxH`. For more than 200 rows, use `virtualList`. */
  export function table(props: TableProps): View;
  /** A text in Markdown, drawn as the app draws the report of an agent. A link opens in the browser, or in the app when it leads to a page of the instance. HTML shows as text. The text scrolls when it's higher than `h` or `maxH`. The app cuts it after 200,000 characters. */
  export function markdown(text: string, props?: MarkdownProps | null): View;
  /** Lines of code with their numbers. They scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters. */
  export function code(text: string, props?: CodeProps | null): View;
  /** The changes in a unified diff, such as the output of `git diff`. The names of the files set the colors of the code. A text without a hunk shows as `code`. The lines scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters. */
  export function diff(patch: string, props?: DiffProps | null): View;
}

/** For `init.js` only. A plugin declares its commands, entries, and pages in `plugin.json`. */
declare module "@usine/desktop/init" {
  import type { Remove, SlotName, InitCommand, InitPage, InitEntries } from "@usine/desktop";

  /** Adds a command to the palette. The app puts `user.` before its ID. A script has at most 100 commands. */
  export function addCommand(command: InitCommand): Remove;
  /** Adds an entry to a place of the window. The app puts `user.` before its ID. A script has at most 32 entries in each place. */
  export function addEntry<S extends SlotName>(slot: S, entry: InitEntries[S]): Remove;
  /** Adds a page to the app. The app puts `user.` before its ID, and `page.open:user.<id>` opens it. A script has at most 32 pages. */
  export function addPage(page: InitPage): Remove;
  /** Runs a command on a key chord, such as `mod+u`. `null` frees the chord. */
  export function bindKey(chord: string, command: string | null): Remove;
}

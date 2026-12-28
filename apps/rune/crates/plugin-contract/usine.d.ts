// What scripts of the usine desktop app can import.
// Generated from contract.json of usine-rune-plugin-contract.

/** Calls `fn` once. A delay under 50 ms counts as 50 ms. A script has at most 100 timers. */
declare function setTimeout(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;

declare function clearTimeout(id: number | undefined): void;

/** Calls `fn` again and again. A delay under 50 ms counts as 50 ms. A script has at most 100 timers. */
declare function setInterval(fn: (...args: any[]) => void, milliseconds?: number, ...args: any[]): number;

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
    | "status_bar";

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
    ran: boolean;
    /** Why the command didn't run. */
    reason: string | null;
  }

  /** An issue or a pull request. */
  export interface Item {
    number: number;
    title: string;
    url: string;
  }

  /** Something that waits for the operator. */
  export interface Need {
    id: string;
    kind: NeedKind;
    title: string;
    summary: string;
    projects: string[];
    runId: string | null;
  }

  export interface Run {
    id: string;
    loop: string;
    agent: string;
    repository: string;
    project: string | null;
    state: RunState;
    startedAt: string;
    endedAt: string | null;
    item: Item | null;
  }

  /** An item that doesn't move. */
  export interface Stalled {
    loop: string;
    repository: string;
    reason: StallReason;
    item: Item | null;
  }

  export interface Worker {
    name: string;
    used: number;
    capacity: number;
    paused: boolean;
  }

  export interface Overview {
    needs: Need[];
    running: Run[];
    recentRuns: Run[];
    stalled: Stalled[];
    workers: Worker[];
  }

  export interface Project {
    id: string;
    name: string;
    repositories: string[];
  }

  export interface Route {
    page: string;
    project: string | null;
  }

  export interface Connection {
    name: string;
    url: string | null;
  }

  export interface Meter {
    used: number;
    capacity: number;
  }

  /** What a status bar entry shows. `icon`, `dot`, and `meter` go before the text, and one item shows one of them. */
  export interface StatusItem {
    text: string;
    /** Muted text after the item's own. */
    detail?: string;
    icon?: Icon;
    /** A dot in the color of `tone`. */
    dot?: boolean;
    /** One bar for each unit of a small capacity. */
    meter?: Meter;
    tone?: Tone;
    /** What assistive technology reads in place of the text. */
    label?: string;
    tooltip?: string;
    /** The command that a press runs. */
    command?: string;
    /** What the command acts on. */
    target?: string;
  }

  export interface Plugin {
    commands?: Record<string, () => unknown>;
    slots?: { status_bar?: Record<string, () => StatusItem | null | undefined> };
  }

  export interface InitCommand {
    /** Lowercase letters, digits, and hyphens. */
    id: string;
    title: string;
    /** A key chord, such as `mod+shift+u`. */
    key?: string;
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

  /** Supplies the handlers of a plugin, one for each ID in its `plugin.json`. Export the result as the default export. */
  export function definePlugin(plugin: Plugin): Plugin;
  export const commands: {
    /** Runs a command of the app. A plugin can run its own commands, and those that only open or arrange something. A script runs at most 32 commands in one frame. The `show` function of an entry can't call this. */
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
  /** Shows a notice that starts with the plugin's name. At most three show in ten seconds. */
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
    /** An ISO 8601 time as an age, such as `5m ago`. A status bar entry that shows one stays current. */
    relativeTime(time: string): string;
    /** A duration, such as `1 h 4 min`. */
    duration(milliseconds: number): string;
    /** A number with a separator between thousands, such as `12,500`. */
    number(value: number): string;
  };
}

/** For `init.js` only. A plugin declares its commands and entries in `plugin.json`. */
declare module "@usine/desktop/init" {
  import type { Remove, SlotName, InitCommand, InitEntry } from "@usine/desktop";

  /** Adds a command to the palette. The app puts `user.` before its ID. A script has at most 100 commands. */
  export function addCommand(command: InitCommand): Remove;
  /** Adds an entry to a place of the window. The app puts `user.` before its ID. A script has at most 32 status bar entries. */
  export function addEntry(slot: SlotName, entry: InitEntry): Remove;
  /** Runs a command on a key chord, such as `mod+u`. `null` frees the chord. */
  export function bindKey(chord: string, command: string | null): Remove;
}

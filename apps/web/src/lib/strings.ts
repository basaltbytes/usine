import type { EffectMoment } from "@usine/core/effect";
import type { BrainView } from "@usine/api/brain";
import type { Harness } from "@usine/core/agent/brain";
import type { StatisticsWindow } from "@usine/api/statistics";
import type { StreamView } from "@usine/api/configuration";

/** The keys that pause an agent or let it go on. */
export const pauseKeys = { key: ".", shown: "⌘. / Ctrl+.", aria: "Meta+. Control+." };

export const composerHint = "Enter to send, Shift+Enter for a new line";
export const composerPlaceholder = (prompt: string) => `${prompt}. ${composerHint}`;

/** Returns the model of `brain` and the label of each option that it sets, separated by `separator`. */
export const modelLine = (
  { model, options }: Pick<BrainView, "model" | "options">,
  separator = " · ",
): string => [model, ...options.map(({ valueLabel }) => valueLabel)].join(separator);

/** Returns a brain as text: its harness's label, model, and options, separated by " · ". */
export const brainLine = (brain: BrainView, harnessLabel: (id: Harness) => string): string =>
  `${harnessLabel(brain.harness)} · ${modelLine(brain)}`;

/** Returns the name of a kind of item, as Board cards show it. */
export const itemKindLabel = (kind: "issue" | "pr"): string => (kind === "pr" ? "PR" : "Issue");

/** Returns the label of a stream in sentence case, such as `Pull request`. */
export const streamLabel = ({ label }: Pick<StreamView, "label">): string =>
  label.charAt(0).toUpperCase() + label.slice(1);

/** Returns the time since `since` in the largest whole unit: `now`, `12m`, `3h`, or `2d`. */
export const elapsedLabel = (since: string, now: number = Date.now()): string => {
  const elapsed = Math.max(0, now - Date.parse(since));
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
};

/** Returns the time since `instant` as a phrase: `just now` or `12m ago`. */
export const agoLabel = (instant: string, now: number): string => {
  const elapsed = elapsedLabel(instant, now);
  return elapsed === "now" ? "just now" : `${elapsed} ago`;
};

/** Returns `instant` as a local date and minute, for example `2026-10-18 17:27`. */
export const timestampLabel = (instant: string): string => {
  const date = new Date(instant);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Returns `instant` as a local day and minute, for example `15 Oct 19:30`. */
export const dayTimeLabel = (instant: string): string => {
  const date = new Date(instant);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** Returns the local day of `date`, for example `22 Oct`. */
export const dayLabel = (date: Date): string => `${date.getDate()} ${MONTHS[date.getMonth()]}`;

/** Returns the local hour and minute of `instant`, for example `19:31`. */
export const hourMinuteLabel = (instant: string): string => timestampLabel(instant).slice(11);

/** Returns the local time of `instant` to the second, for example `19:31:03`. */
export const clockLabel = (instant: string): string => {
  const date = new Date(instant);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

/** Returns a duration in its largest useful units: `25s`, `22 min`, or `1 h 4 min`. */
export const durationLabel = (milliseconds: number): string => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return minutes % 60 === 0
    ? `${Math.floor(minutes / 60)} h`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** Returns a duration in whole units, rounded down: `40s`, `22m`, or `1h 4m`. */
export const shortDurationLabel = (milliseconds: number): string => {
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.floor(milliseconds / 1000))}s`;
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Returns a duration as `durationLabel` does, with `under 1s` below a second and days and hours
 * from two days up: `3 d 4 h`.
 */
export const spanLabel = (milliseconds: number): string => {
  if (milliseconds < 1000) return "under 1s";
  if (milliseconds < 2 * DAY) return durationLabel(milliseconds);
  const hours = Math.round(milliseconds / HOUR);
  return hours % 24 === 0 ? `${hours / 24} d` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
};

export const windowLabels = {
  "7d": "7 days",
  "30d": "30 days",
  all: "All",
} as const satisfies Record<StatisticsWindow, string>;

/** Returns the end of an empty-state fragment, such as `in the last 7 days`, or `yet` for all. */
export const windowPhrase = (window: StatisticsWindow): string =>
  window === "all" ? "yet" : `in the last ${windowLabels[window]}`;

/** Returns a token count in compact notation: `950`, `27.3K`, or `1.2M`. */
export const tokensLabel = (tokens: number): string =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(tokens);

/** Returns a token count as `tokensLabel` does, with a small `k`: `265.9k` or `1.2M`. */
export const shortTokensLabel = (tokens: number): string => tokensLabel(tokens).replace("K", "k");

/** Returns dollars to the cent, for example `$1.25`, or `under $0.01` for less than a cent. */
export const usdLabel = (usd: number): string =>
  usd > 0 && usd < 0.005 ? "under $0.01" : `$${usd.toFixed(2)}`;

/** Returns the length of a rate-limit window, for example `7-day` or `5-hour`. */
export const windowLabel = (minutes: number): string =>
  minutes % 1440 === 0
    ? `${minutes / 1440}-day`
    : minutes % 60 === 0
      ? `${minutes / 60}-hour`
      : `${minutes}-minute`;

export const loadingPage = "Loading…";
export const pageUnavailable = "Could not load the page";
export const tryAgain = "Try again";
export const serverUnreachable = "Server unreachable";
export const retryLabel = "Retry";

export const membersLabel = "Members";
export const tokensPageLabel = "Tokens";
export const signOutLabel = "Sign out";

export const noIssueLaneLabel = "No lane (no labels)";
export const repositoryFilterLabel = "Repository";
export const allRepositoriesLabel = "All repositories";
export const repositoryCountLabel = (count: number): string => `${count} repositories`;

export const filterCopy = {
  filter: "Filter",
  search: "Filter…",
  empty: "No matches",
  is: "is",
  applied: (field: string, value: string) => `${field} is ${value}`,
  remove: "Remove filter",
};

export const refreshCopy = {
  disconnected: "Live updates disconnected. Checking every minute.",
  label: "Last updated",
  waiting: "Waiting for the first refresh",
  failed: (sources: string) =>
    `Refresh failing for over a minute: ${sources}. Showing last available data.`,
};

export const accountLabel = "Account";
export const noAccessTitle = "No project access";
export const noAccessDescription =
  "Ask an instance admin to grant you a role. You can still manage your tokens or sign out.";
export const signInRefusedTitle = "Sign-in not allowed";

export const pageNotShownCopy = {
  title: "Page not shown",
  description: "Hidden by web_pages: essential.",
  command: "usine config edit settings instance",
  supervisor: "Supervisor not ready",
  supervisorSetup: "An instance admin sets it up at /setup.",
};

/** Returns a loop's name without its project, such as `review-pr` for `usine/review-pr`. */
export const loopShortName = (loop: string): string => loop.slice(loop.indexOf("/") + 1);

/** The heading of the screen that a web UI shows to an instance of another release. */
export const versionMismatchTitle = "Version mismatch";

/**
 * Returns the sentence of the version-mismatch screen, which names the instance's release `server`
 * and the UI's `client`, and says what loads the matching UI: a reload in a browser tab, and the
 * app of the instance's release on the desktop.
 */
export const versionMismatchCopy = (
  server: string,
  client: string,
  app: "browser" | "desktop",
): string =>
  app === "browser"
    ? `This page is usine ${client}, and this instance runs usine ${server}. They must have the same version. Reload to load the page that the instance serves now.`
    : `This app is usine ${client}, and this instance runs usine ${server}. They must have the same version. Install the usine app ${server} to connect to this instance.`;

/** The button of the version-mismatch screen that loads the page that the instance serves. */
export const reloadLabel = "Reload";

export const effectMoments = {
  tool: "when the agent called a tool",
  ci_green: "when CI passed",
  failed: "when the run failed",
  succeeded: "when the run succeeded",
  canceled: "when the run was canceled",
  handed_off: "when the fix run took over",
  start: "when the attempt started",
  question: "after the agent's question",
  blocked: "after the agent's blocker",
  outcome: "for the run's outcome",
} satisfies Record<EffectMoment, string>;

const effectStates = new Map([
  ["pending", "Waiting"],
  ["applying", "Applying"],
  ["applied", "Applied"],
  ["reverted", "Reverted"],
  ["failed", "Failed"],
  ["unbound", "Could not prepare arguments"],
]);

export const effectStateLabel = (state: string) => effectStates.get(state) ?? "Unknown status";

import semver from "semver";
import { localUrl } from "./deployment.ts";
import type { InstanceDirectory } from "@usine/core/instance";
import { DateTime, Duration, Effect, Option, Result, Schema } from "effect";
import { type Port, packageVersion } from "./cli.ts";
import {
  SERVER_PACKAGE,
  compareVersions,
  installedInInstance,
  readManifest,
  realPathOrSelf,
  serverPin,
} from "./instance/manifest.ts";
import type { InstanceRecord } from "./instance/record.ts";
import {
  type ListedGitHubAccess,
  type ListedGitHubIdentity,
  type ListedRun,
  listRuns,
  readGitHubAccess,
  readGitHubIdentity,
  readUnloadedPlugins,
} from "./instance/operator-api.ts";
import { type InstanceState, probeInstance } from "./instance/state.ts";
import { supervisingService } from "./instance/service.ts";
import { LaunchdService } from "./instance/launchd.ts";
import { instanceUpgradeChannel } from "./upgrade/channel.ts";
import { resolveVersion } from "./registry.ts";

/** What `usine status` prints, and whether a process holds the instance. */
export interface StatusReport {
  readonly running: boolean;
  readonly lines: ReadonlyArray<string>;
}

/** The Run states that count as open, in lifecycle order from the latest. */
const OPEN_STATES = ["Running", "Queued", "Waiting", "Pending"];

const ago = (since: DateTime.Utc, now: DateTime.Utc): string => {
  const seconds = Math.max(0, Math.floor(Duration.toSeconds(DateTime.distance(since, now))));
  return `${seconds === 0 ? "0s" : Duration.format(Duration.seconds(seconds))} ago`;
};

const field = (label: string, value: string) => `  ${label.padEnd(10)}${value}`;

/** A line under the previous field, aligned with its value. */
const continued = (value: string) => field("", value);

/** Returns `count` and `noun`, with an `s` unless `count` is 1, such as `2 problems`. */
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Summarizes the open Runs by state, such as `2 running, 1 queued`. */
const openRuns = (runs: ReadonlyArray<ListedRun>): string => {
  const counts = OPEN_STATES.map(
    (state) => [state, runs.filter((run) => run.state === state).length] as const,
  ).filter(([, count]) => count > 0);
  return counts.length === 0
    ? "none open"
    : counts.map(([state, count]) => `${count} ${state.toLowerCase()}`).join(", ");
};

/** Describes how the instance acts on GitHub, such as `octocat, personal identity, token from gh`. */
const gitHubLine = (identity: ListedGitHubIdentity): string =>
  identity.kind === "app"
    ? `${identity.login}, GitHub App`
    : `${identity.login}, personal identity, token from ${identity.source === "gh" ? "gh" : "USINE_GITHUB_TOKEN"}`;

/**
 * Describes the latest GitHub access check, such as `access ok, checked 3m ago`, then each
 * problem's title and detail on one line and its link on the next.
 */
const accessLines = (access: ListedGitHubAccess, now: DateTime.Utc): ReadonlyArray<string> =>
  Option.match(access.checkedAt, {
    onNone: () => ["access not checked yet"],
    onSome: (checkedAt) => {
      const count = access.problems.length + access.undecoded;
      const checked = `checked ${ago(checkedAt, now)}`;
      if (count === 0) return [`access ok, ${checked}`];
      return [
        `${plural(count, "access problem")}, ${checked}`,
        ...access.problems.flatMap(({ title, message, links }) => [
          `${title}. ${message}`,
          ...links.map(({ label, url }) => `${label}: ${url}`),
        ]),
        ...(access.undecoded === 0
          ? []
          : [
              `${plural(access.undecoded, "problem")} that this usine version can't describe; see Needs attention in the web UI.`,
            ]),
      ];
    },
  });

/**
 * Returns the `github` field: the identity, and under it the latest access check, which only a
 * GitHub App has. When neither can be read, as in setup mode, only the identity's reason shows.
 */
const gitHubLines = Effect.fn("Cli.statusGitHub")(function* (
  port: Port,
  directory: InstanceDirectory,
  now: DateTime.Utc,
) {
  const identity = yield* readGitHubIdentity(port, directory).pipe(
    Effect.map((found): Result.Result<ListedGitHubIdentity, string> => Result.succeed(found)),
    Effect.catchTag("OperatorApiError", (error) => Effect.succeed(Result.fail(error.reason))),
  );
  if (Result.isSuccess(identity) && identity.success.kind === "personal")
    return [field("github", gitHubLine(identity.success))];
  const access = yield* readGitHubAccess(port, directory).pipe(
    Effect.map((checked): Result.Result<ListedGitHubAccess, string> => Result.succeed(checked)),
    Effect.catchTag("OperatorApiError", (error) => Effect.succeed(Result.fail(error.reason))),
  );
  const identityLine = Result.match(identity, {
    onSuccess: gitHubLine,
    onFailure: (reason) => `unavailable: ${reason}`,
  });
  const accessStatus = Result.match(access, {
    onSuccess: (checked) => accessLines(checked, now),
    onFailure: (reason) => (Result.isSuccess(identity) ? [`access unavailable: ${reason}`] : []),
  });
  return [field("github", identityLine), ...accessStatus.map(continued)];
});

const OLDER_INSTANCE = "unknown: the running usine is older than this CLI's release";

/** Returns the line that names the plugins that aren't loaded, or `None` when all are. */
const pluginsLine = (port: Port, directory: InstanceDirectory) =>
  readUnloadedPlugins(port, directory).pipe(
    Effect.map((names) =>
      names.length === 0
        ? Option.none<string>()
        : Option.some(`${names.join(", ")} ${names.length === 1 ? "isn't" : "aren't"} loaded`),
    ),
    Effect.catchTags({
      OperatorApiError: (error) => Effect.succeedSome(`unavailable: ${error.reason}`),
      OlderInstanceError: () => Effect.succeedSome(OLDER_INSTANCE),
    }),
    Effect.map(Option.map((value) => field("plugins", value))),
  );

/**
 * Reports a verified supervising service, or `None` for an unsupervised process.
 */
const serviceLine = (record: InstanceRecord) =>
  supervisingService(record).pipe(
    Effect.map(
      Option.map((unit) =>
        field(
          "service",
          `${unit}, managed with ${Schema.is(LaunchdService)(unit) ? "launchctl" : "systemctl"}`,
        ),
      ),
    ),
    Effect.catchTags({
      LaunchctlError: (error) =>
        Effect.succeedSome(field("service", `${error.service}, unknown: ${error.reason}`)),
      SystemctlError: (error) =>
        Effect.succeedSome(field("service", `${error.unit}, unknown: ${error.reason}`)),
    }),
  );

/** Returns the update line for an engine installed from a pin, or `None` for other engines. */
const updateLine = Effect.fn("Cli.statusUpdate")(function* (
  directory: InstanceDirectory,
  record: InstanceRecord,
  installed: boolean,
) {
  if (!installed) return Option.none<string>();
  const manifest = yield* readManifest(directory).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the instance's package.json", {
        path: error.path,
        reason: error.reason,
      }),
    ),
    Effect.orElseSucceed(() => Option.none()),
  );
  const pin = Option.flatMap(manifest, serverPin);
  if (Option.isNone(pin)) return Option.none<string>();
  const channel = yield* instanceUpgradeChannel(directory);
  const pinned = semver.valid(pin.value.spec) ?? record.version;
  const updateStatusLine = yield* resolveVersion(directory, SERVER_PACKAGE, channel).pipe(
    Effect.map((release) => {
      const comparison = compareVersions(release, pinned);
      if (comparison > 0) {
        return field(
          "update",
          `${SERVER_PACKAGE} ${release} is available on ${channel}. Run usine upgrade.`,
        );
      }
      return field(
        "update",
        comparison < 0
          ? `none, ${pinned} is newer than the ${channel} release (${release})`
          : `none, ${pinned} is the newest ${channel} release`,
      );
    }),
    Effect.catchTag("PackageLookupError", (error) =>
      Effect.succeed(field("update", `unknown on ${channel}: ${error.reason}`)),
    ),
  );
  return Option.some(updateStatusLine);
});

const runningLines = Effect.fn("Cli.statusRunning")(function* (
  directory: InstanceDirectory,
  record: InstanceRecord,
) {
  const now = yield* DateTime.now;
  const runs = yield* listRuns(record.launch.port, directory).pipe(
    Effect.map(openRuns),
    Effect.catchTags({
      OperatorApiError: (error) => Effect.succeed(`unavailable: ${error.reason}`),
      OlderInstanceError: () => Effect.succeed(OLDER_INSTANCE),
    }),
  );
  const github = yield* gitHubLines(record.launch.port, directory, now);
  const plugins = yield* pluginsLine(record.launch.port, directory);
  const instancePath = yield* realPathOrSelf(directory);
  const scriptPath = yield* realPathOrSelf(record.launch.script);
  const installed = installedInInstance(instancePath, scriptPath);
  const serviceStatus = yield* serviceLine(record);
  const lines = [
    record.stoppingSince === undefined
      ? `usine is running in ${directory}.`
      : `usine is stopping in ${directory}. Its drain started at ${DateTime.formatIso(record.stoppingSince)} (${ago(record.stoppingSince, now)}).`,
    field("pid", String(record.pid)),
    field("address", localUrl(record.launch)),
    ...Option.toArray(Option.map(record.launch.origin, (origin) => field("origin", origin))),
    field(
      "engine",
      `${SERVER_PACKAGE} ${record.version}, ${installed ? "installed in the instance" : `from ${record.launch.script}`}`,
    ),
    ...github,
    field("started", `${DateTime.formatIso(record.startedAt)} (${ago(record.startedAt, now)})`),
    ...Option.toArray(serviceStatus),
    ...Option.toArray(plugins),
    field("runs", runs),
  ];
  // The same entry point at another version means that the install changed after the start.
  if (process.argv[1] === record.launch.script) {
    const version = yield* packageVersion().pipe(Effect.option);
    if (Option.isSome(version) && version.value !== record.version) {
      lines.push(
        field("installed", `${SERVER_PACKAGE} ${version.value}. Run usine restart to run it.`),
      );
    }
  }
  const updateStatus = yield* updateLine(directory, record, installed);
  lines.push(...Option.toArray(updateStatus));
  return lines;
});

const reportOf = Effect.fn("Cli.statusReport")(function* (
  directory: InstanceDirectory,
  state: InstanceState,
) {
  switch (state._tag) {
    case "Running":
      return { running: true, lines: yield* runningLines(directory, state.record) };
    case "Unrecorded":
      return {
        running: true,
        lines: [
          Option.match(state.pid, {
            onNone: () =>
              `A process holds .usine/instance.lock in ${directory}, but .usine/instance.pid names no running process.`,
            onSome: (pid) =>
              `usine is running in ${directory} with pid ${pid}, without .usine/instance.json. It is a usine version that doesn't write one, or it is still starting.`,
          }),
        ],
      };
    case "Stopped":
      return {
        running: false,
        lines: [
          `usine is not running in ${directory}.`,
          ...Option.toArray(
            Option.map(state.stale, (pid) =>
              field(
                "stale",
                `pid ${pid} in .usine/ exited without removing its files. The next usine up replaces them.`,
              ),
            ),
          ),
        ],
      };
  }
});

/**
 * Reads whether `usine up` runs in the instance folder, with up to four requests to its operator
 * API and, for an engine installed from a pin, one `npm view`.
 */
export const status = Effect.fn("Cli.status")(function* (directory: InstanceDirectory) {
  const instanceProbe = yield* probeInstance(directory);
  const report: StatusReport = yield* reportOf(directory, instanceProbe);
  return report;
});

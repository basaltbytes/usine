// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
// The Node server adapter requires native HTTP server and connection types.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
import { AccessProblem, AppIdentity, AppOwnedByOtherAccount } from "@usine/github/diagnosis";
import { AppSlug } from "@usine/github/github-app";
import { AccessProblem as AccessProblemView } from "@usine/api/github";
import { Notice } from "@usine/core/display";
import { accessProblemNotice } from "@usine/orchestrator/operator";
import { DateTime, Effect, Fiber, Layer, Schedule, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, assert, describe, it } from "@effect/vitest";
import { freePort } from "./support/port.ts";
import { Port, SERVER_HOST } from "../src/cli.ts";
import { holdInstance } from "../src/instance/lock.ts";
import {
  InstanceLaunch,
  InstanceRecord,
  ProcessId,
  instanceFiles,
} from "../src/instance/record.ts";
import { OlderInstanceError, OperatorApiError, listRuns } from "../src/instance/operator-api.ts";
import { status } from "../src/status.ts";

const folders: Array<string> = [];
const servers: Array<Server> = [];

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
      yield* Effect.forEach(
        servers.splice(0),
        (server) =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
        { concurrency: "unbounded" },
      );
    }),
  ),
);

const instanceFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "usine-status-"));
  folders.push(folder);
  mkdirSync(join(folder, ".usine"));
  writeFileSync(join(folder, ".usine/admin-token"), "l".repeat(43), { mode: 0o600 });
  return InstanceDirectory.make(folder);
};

const PortAddress = Schema.Struct({ port: Port });

/** A response of the operator API. */
interface Answer {
  readonly status: number;
  readonly body: Schema.Json;
}

const appIdentity: Answer = {
  status: 200,
  body: { kind: "app", login: "usine-acme[bot]", app: "usine-acme" },
};

const checkedNow: Answer = {
  status: 200,
  body: { checkedAt: "2026-10-25T16:00:00.000Z", problems: [] },
};

/**
 * Serves `GET /api/views/navigation` with `runs`, `GET /api/github` with `github`,
 * `GET /api/github/access` with `access`, and `GET /api/configuration/plugins` with `plugins` on a
 * free port, as a running instance would, and records each requested path in `requested`. Without
 * `runs`, it answers HTTP 404 for the view and the plugins, as an instance of a release from before
 * them does. It never answers a request for `plugins` that are `"stalled"`.
 */
const fakeOperatorApi = (
  runs: ReadonlyArray<{ id: string; state: Schema.Json }> | null,
  github: Answer = appIdentity,
  access: Answer = checkedNow,
  requested: Array<string> = [],
  plugins: Answer | "stalled" = { status: 200, body: { plugins: [] } },
) =>
  Effect.gen(function* () {
    const server = createServer((request, response) => {
      requested.push(request.url ?? "");
      const answer =
        request.url === "/api/github"
          ? github
          : request.url === "/api/github/access"
            ? access
            : request.url === "/api/configuration/plugins" && runs !== null
              ? plugins
              : undefined;
      if (answer === "stalled") return;
      if (answer !== undefined) {
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(jsonKey(answer.body));
        return;
      }
      if (request.url !== "/api/views/navigation" || runs === null) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        jsonKey({
          _tag: "Ready",
          projects: [{ repository: "acme/widgets", runs }],
          loops: [],
          needsYou: [],
        }),
      );
    });
    servers.push(server);
    yield* Effect.callback<void>((resume) => {
      const resolve = (value: void) => resume(Effect.succeed(value));
      server.listen({ host: SERVER_HOST, port: 0 }, resolve);
    });
    return (yield* Schema.decodeUnknownEffect(PortAddress)(server.address())).port;
  });

const recordFor = (port: Port, script = "/opt/usine/apps/server/dist/main.js") =>
  InstanceRecord.make({
    pid: ProcessId.make(process.pid),
    version: "1.2.3",
    startedAt: DateTime.makeUnsafe("2026-10-25T16:00:00.000Z"),
    launch: InstanceLaunch.make({
      node: process.execPath,
      nodeOptions: [],
      script,
      port,
      logLevel: "Info",
      allowVolatileInstance: false,
    }),
  });

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

/** The incident: the App of the personal account `andril-huco`, and a registry repository of an organization. */
const incident = AppOwnedByOtherAccount.make({
  app: AppIdentity.make({
    slug: AppSlug.make("usine-andril"),
    owner: GitHubAccount.make({ login: "andril-huco", type: "User" }),
    settingsUrl: "https://github.com/settings/apps/usine-andril",
    installUrl: "https://github.com/apps/usine-andril/installations/new",
  }),
  account: GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" }),
  repositories: [RepositoryName.make("Humans-Connexion/OSports_Odoo")],
});

// The incident is a valid problem, and its record and the contract's copy have the same JSON; the
// test encodes it, and the notice that the server builds for it, synchronously.
// @effect-diagnostics-next-line schemaSync:off
const encodedIncident = Schema.encodeSync(AccessProblem)(incident);
// @effect-diagnostics-next-line schemaSync:off
const incidentView = Schema.decodeSync(AccessProblemView)(encodedIncident);
const incidentEntry = {
  problem: encodedIncident,
  // @effect-diagnostics-next-line schemaSync:off
  notice: Schema.encodeSync(Notice)(accessProblemNotice(incidentView)),
};

/** Returns an access check that ended `minutes` ago, with the entries `problems`. */
const checkedAgo = (minutes: number, problems: ReadonlyArray<Schema.Json>) =>
  Effect.map(DateTime.now, (now): Answer => ({
    status: 200,
    body: {
      checkedAt: DateTime.formatIso(DateTime.subtract(now, { minutes })),
      problems: [...problems],
    },
  }));

/** Returns the lines that follow the `github` line. */
const afterGitHub = (lines: ReadonlyArray<string>) => {
  const github = lines.findIndex((entry) => entry.startsWith("  github "));
  const started = lines.findIndex((entry) => entry.startsWith("  started "));
  return lines.slice(github + 1, started);
};

const statusWhileHeld = (directory: InstanceDirectory, port: Port) =>
  Effect.gen(function* () {
    yield* holdInstance(directory, recordFor(port));
    return yield* status(directory);
  }).pipe(Effect.scoped, Effect.provide(services));

describe("usine status", () => {
  it.live.each([
    {
      case: "a personal identity with the token from gh",
      github: { status: 200, body: { kind: "personal", login: "octocat", source: "gh" } },
      line: "  github    octocat, personal identity, token from gh",
    },
    {
      case: "a personal identity with the token from USINE_GITHUB_TOKEN",
      github: { status: 200, body: { kind: "personal", login: "octocat", source: "environment" } },
      line: "  github    octocat, personal identity, token from USINE_GITHUB_TOKEN",
    },
    {
      case: "the GitHub App",
      github: {
        status: 200,
        body: { kind: "app", login: "usine-acme[bot]", app: "usine-acme" },
      },
      line: "  github    usine-acme[bot], GitHub App",
    },
    {
      case: "setup mode",
      github: {
        status: 503,
        body: {
          error: "BackendUnavailableError",
          message: "The GitHub identity is unavailable until setup connects GitHub.",
        },
      },
      line: "  github    unavailable: The GitHub identity is unavailable until setup connects GitHub.",
    },
  ])("names how the instance acts on GitHub for $case", ({ github, line }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* fakeOperatorApi([{ id: "run-1", state: "Running" }], github);
      const report = yield* statusWhileHeld(directory, port);
      const engine = report.lines.findIndex((entry) => entry.startsWith("  engine "));
      assert.strictEqual(report.lines[engine + 1], line);
    }),
  );

  it.live("prints the GitHub App's access under its identity, with each problem and its link", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const clearAccess = yield* checkedAgo(3, []);
      const clear = yield* fakeOperatorApi([], appIdentity, clearAccess);
      const clearLines = afterGitHub((yield* statusWhileHeld(directory, clear)).lines);
      assert.lengthOf(clearLines, 1);
      assert.match(clearLines[0] ?? "", /^ {12}access ok, checked 3m( \d+s)? ago$/u);

      const incidentAccess = yield* checkedAgo(1, [incidentEntry]);
      const incidentPort = yield* fakeOperatorApi([], appIdentity, incidentAccess);
      const [count, ...problem] = afterGitHub(
        (yield* statusWhileHeld(directory, incidentPort)).lines,
      );
      assert.match(count ?? "", /^ {12}1 access problem, checked 1m( \d+s)? ago$/u);
      assert.deepStrictEqual(problem, [
        "            GitHub App can't be installed on Humans-Connexion. andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app.",
        "            Open advanced settings: https://github.com/settings/apps/usine-andril/advanced",
      ]);
    }),
  );

  it.live.each([
    {
      case: "before the first check",
      access: { status: 200, body: { checkedAt: null, problems: [] } },
      lines: ["            access not checked yet"],
    },
    {
      case: "when the access can't be read",
      access: {
        status: 403,
        body: {
          code: "access.denied",
          data: { reason: "permission", permission: "admin", operation: "operator.githubAccess" },
          message: "You need the admin permission to call operator.githubAccess.",
        },
      },
      lines: [
        "            access unavailable: You need the admin permission to call operator.githubAccess. (access.denied)",
      ],
    },
  ])("says so $case", ({ access, lines }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* fakeOperatorApi([], appIdentity, access);
      const report = yield* statusWhileHeld(directory, port);
      assert.deepStrictEqual(afterGitHub(report.lines), lines);
    }),
  );

  it.live("counts the problems that this version can't describe and prints the others", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      // An entry of another version, whose notice this version can't read.
      const future = { problem: { _tag: "AppFromTheFuture" }, notice: { kind: "future" } };
      const access = yield* checkedAgo(1, [future, incidentEntry, future]);
      const port = yield* fakeOperatorApi([], appIdentity, access);
      const lines = afterGitHub((yield* statusWhileHeld(directory, port)).lines);
      assert.match(lines[0] ?? "", /^ {12}3 access problems, checked 1m( \d+s)? ago$/u);
      assert.lengthOf(lines, 4);
      assert.include(lines[1], "GitHub App can't be installed on Humans-Connexion.");
      assert.strictEqual(
        lines[3],
        "            2 problems that this usine version can't describe; see Needs attention in the web UI.",
      );
    }),
  );

  it.live("reads no access for a personal identity, and only the identity in setup mode", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const requested: Array<string> = [];
      const personal = yield* fakeOperatorApi(
        [],
        { status: 200, body: { kind: "personal", login: "octocat", source: "gh" } },
        checkedNow,
        requested,
      );
      const personalLines = afterGitHub((yield* statusWhileHeld(directory, personal)).lines);
      assert.deepStrictEqual(personalLines, []);
      assert.notInclude(requested, "/api/github/access");

      const setupMode = {
        status: 503,
        body: {
          error: "BackendUnavailableError",
          message: "GitHub isn't connected. Finish setup to use operator actions.",
        },
      };
      const setup = yield* fakeOperatorApi([], setupMode, setupMode);
      const setupLines = afterGitHub((yield* statusWhileHeld(directory, setup)).lines);
      assert.deepStrictEqual(setupLines, []);
    }),
  );

  it.live(
    "counts the open runs by the tag of each state, and leaves out a state it doesn't know",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const label = (message: string) => ({ code: "run.state.fixture", data: {}, message });
        const port = yield* fakeOperatorApi([
          { id: "run-1", state: { _tag: "Running", label: label("Running") } },
          { id: "run-2", state: { _tag: "Queued", label: label("Queued") } },
          { id: "run-3", state: { _tag: "Parked", label: label("Parked until Monday") } },
        ]);
        const report = yield* statusWhileHeld(directory, port);
        assert.include(report.lines, "  runs      1 running, 1 queued");
      }),
  );

  // The status looked normal while a plugin's loops and rules started nothing.
  it.live.each([
    {
      case: "one plugin",
      loads: { github: "Loaded", sentry: "Refused" },
      line: "sentry isn't loaded",
    },
    {
      case: "two plugins",
      loads: { github: "Loaded", sentry: "Refused", echo: "Failed" },
      line: "sentry, echo aren't loaded",
    },
    { case: "no plugin", loads: { github: "Loaded", sentry: "Loaded" }, line: null },
  ])("names the plugins that aren't loaded: $case", ({ loads, line }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const plugins: Answer = {
        status: 200,
        body: { plugins: Object.entries(loads).map(([name, load]) => ({ name, load })) },
      };
      const port = yield* fakeOperatorApi([], appIdentity, checkedNow, [], plugins);
      const { lines } = yield* statusWhileHeld(directory, port);
      assert.deepStrictEqual(
        lines.filter((entry) => entry.startsWith("  plugins ")),
        line === null ? [] : [`  plugins   ${line}`],
      );
    }),
  );

  // An operator took a failed read of the plugins for an instance with all plugins loaded.
  it.live("says that the plugins are unavailable when the operator API refuses the request", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const plugins: Answer = {
        status: 503,
        body: { code: "setup.pending", message: "Finish setup to read the plugins." },
      };
      const port = yield* fakeOperatorApi([], appIdentity, checkedNow, [], plugins);
      const { lines } = yield* statusWhileHeld(directory, port);
      assert.include(
        lines,
        "  plugins   unavailable: Finish setup to read the plugins. (setup.pending)",
      );
    }),
  );

  // A load state of a later release was reported as a plugin that isn't loaded, and an empty
  // name gave a line that named no plugin.
  it.live.each([
    { case: "an unknown load state", plugin: { name: "echo", load: "Pending" } },
    { case: "an empty name", plugin: { name: "", load: "Failed" } },
  ])("says that the plugins are unavailable when one has $case", ({ plugin }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const plugins: Answer = { status: 200, body: { plugins: [plugin] } };
      const port = yield* fakeOperatorApi([], appIdentity, checkedNow, [], plugins);
      const { lines } = yield* statusWhileHeld(directory, port);
      const line = lines.find((entry) => entry.startsWith("  plugins "));
      assert.match(line ?? "", /^ {2}plugins {3}unavailable: /u);
    }),
  );

  // The command waited without end for an instance that accepts the request and never answers.
  it.effect("says that the plugins are unavailable when the operator API stalls", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const requested: Array<string> = [];
      const port = yield* fakeOperatorApi([], appIdentity, checkedNow, requested, "stalled");
      const report = yield* Effect.forkChild(statusWhileHeld(directory, port));
      yield* Effect.sync(() => requested.includes("/api/configuration/plugins")).pipe(
        Effect.repeat({ until: (sent) => sent, schedule: Schedule.spaced("10 millis") }),
        // Below the test timeout of 5 seconds, so a request that is never sent fails here.
        Effect.timeout("4 seconds"),
        TestClock.withLive,
      );
      yield* TestClock.adjust("5 seconds");
      const { lines } = yield* Fiber.join(report);
      const line = lines.find((entry) => entry.startsWith("  plugins "));
      assert.match(line ?? "", /^ {2}plugins {3}unavailable: /u);
    }),
  );

  it.live("says that the runs are unavailable when the operator API doesn't answer", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const report = yield* statusWhileHeld(directory, port);
      assert.isTrue(report.running);
      assert.match(report.lines.join("\n"), /runs {6}unavailable: /u);
      const error = yield* listRuns(port, directory).pipe(Effect.flip, Effect.provide(services));
      assert.instanceOf(error, OperatorApiError);
      assert.strictEqual(error.url, `http://127.0.0.1:${port}/api/views/navigation`);
    }),
  );

  it.live(
    "says that an instance of an older release, without the views, doesn't list its runs or plugins",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const port = yield* fakeOperatorApi(null);
        const report = yield* statusWhileHeld(directory, port);
        assert.include(
          report.lines,
          "  runs      unknown: the running usine is older than this CLI's release",
        );
        assert.include(
          report.lines,
          "  plugins   unknown: the running usine is older than this CLI's release",
        );
        const error = yield* listRuns(port, directory).pipe(Effect.flip, Effect.provide(services));
        assert.instanceOf(error, OlderInstanceError);
        assert.strictEqual(error.url, `http://127.0.0.1:${port}/api/views/navigation`);
      }),
  );

  it.live("lists the runs of an instance of another release, without a version header", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const sent: Array<string | Array<string> | undefined> = [];
      // Refuses a version header as an instance of another release does.
      const server = createServer((request, response) => {
        sent.push(request.headers["x-usine-api-version"]);
        if (request.headers["x-usine-api-version"] !== undefined) {
          response.writeHead(426, { "content-type": "application/json" });
          response.end(
            jsonKey({
              code: "api.version_mismatch",
              data: { server: "9.9.9", client: "0.0.1" },
              message:
                "This app (0.0.1) and this instance (usine 9.9.9) must have the same version.",
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          jsonKey({ projects: [{ runs: [{ id: "run-1", state: { _tag: "Running" } }] }] }),
        );
      });
      servers.push(server);
      yield* Effect.callback<void>((resume) => {
        server.listen({ host: SERVER_HOST, port: 0 }, () => resume(Effect.void));
      });
      const { port } = yield* Schema.decodeUnknownEffect(PortAddress)(server.address());
      const runs = yield* listRuns(port, directory).pipe(Effect.provide(services));
      assert.deepStrictEqual(
        runs.map(({ id, state }) => [id, state]),
        [["run-1", "Running"]],
      );
      assert.deepStrictEqual(sent, [undefined]);
    }),
  );

  it.live("says to restart to run a newly installed version", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* fakeOperatorApi([]);
      yield* holdInstance(directory, recordFor(port, process.argv[1]));
      const report = yield* status(directory);
      const installed = report.lines.find((entry) => entry.startsWith("  installed "));
      assert.match(installed ?? "", /@usine\/server \S+\. Run usine restart to run it\.$/u);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("reports a stopped instance and the stale files of one that crashed", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const clean = yield* status(directory).pipe(Effect.provide(services));
      assert.isFalse(clean.running);
      assert.deepStrictEqual(clean.lines, [`usine is not running in ${directory}.`]);

      const files = instanceFiles(directory);
      mkdirSync(files.folder, { recursive: true });
      writeFileSync(files.pid, "4242\n");
      const crashed = yield* status(directory).pipe(Effect.provide(services));
      assert.isFalse(crashed.running);
      assert.match(crashed.lines.join("\n"), /stale {5}pid 4242 in \.usine\/ exited/u);
    }),
  );
});

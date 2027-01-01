// @module-tag timing
import { freePort } from "./support/port.ts";
import { Host } from "../src/deployment.ts";
import { failureMessage } from "../src/failure-message.ts";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { ComputerName } from "@usine/core/computer";
import { InstanceDirectory } from "@usine/core/instance";
import { GITHUB_APP_SECRETS_PATH } from "@usine/github/local-secrets";
import {
  ConfigProvider,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { assert, describe, it } from "@effect/vitest";
import {
  CLI_USAGE,
  BrowserOpenError,
  CliUsageError,
  Port,
  PortInUseError,
  SERVER_HOST,
  openBrowser,
  parseCli,
} from "../src/cli.ts";
import { holdInstance } from "../src/instance/lock.ts";
import { InstanceLaunch, InstanceRecord, ProcessId } from "../src/instance/record.ts";
import { listenForStartup } from "../src/listener.ts";
import { volatileRoot, volatileRoots } from "../src/path.ts";
import { replaceGitHubApp } from "../src/replace-github-app.ts";
import { ReplaceAppError } from "../src/setup/replace-app.ts";

const CLI = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const noEnvironment = {
  host: Option.none<string>(),
  web: Option.none<string>(),
  uiUrl: Option.none<string>(),
  noWeb: Option.none<string>(),
  allowInsecureHttp: Option.none<string>(),
  port: Option.none<string>(),
  origin: Option.none<string>(),
  logLevel: Option.none<string>(),
  allowVolatileInstance: Option.none<string>(),
};

describe("usine CLI", () => {
  it.effect("keeps the issue text and optional destination for the selected instance", () =>
    Effect.gen(function* () {
      const args = [
        "create-issue",
        "tools",
        "acme/api",
        "--body",
        "First\nSecond",
        "--title",
        "Backups",
      ];
      const local = yield* parseCli(args, noEnvironment);
      assert(local._tag === "CreateIssueCommand");
      assert.deepStrictEqual(
        { ...local.request },
        {
          project: "tools",
          repository: "acme/api",
          title: "Backups",
          body: "First\nSecond",
        },
      );
      const remote = yield* parseCli(
        [...args, "--origin", "https://usine.example", "--lane", "Ready"],
        noEnvironment,
      );
      assert(remote._tag === "CreateIssueCommand");
      assert.strictEqual(remote.request.toLane, "Ready");
      assert.deepEqual(remote.origin, Option.some("https://usine.example"));
      for (const invalid of [
        args.slice(0, -2),
        [...args, "--lane"],
        [...args, "--title", "Duplicate"],
      ]) {
        const error = yield* Effect.flip(parseCli(invalid, noEnvironment));
        assert.equal(error._tag, "CliUsageError");
      }
    }),
  );

  it.effect("parses workflow reruns for a local or remote instance", () =>
    Effect.gen(function* () {
      const args = ["rerun-workflow", "acme/api", "43098104121"];
      const local = yield* parseCli(args, noEnvironment);
      assert(local._tag === "RerunWorkflowCommand");
      assert.deepEqual(
        { ...local.request },
        { repository: "acme/api", workflowRunId: 43098104121, failedOnly: false },
      );
      assert.isTrue(Option.isNone(local.origin));
      const remote = yield* parseCli(
        [...args, "--failed", "--origin", "https://usine.example"],
        noEnvironment,
      );
      assert(remote._tag === "RerunWorkflowCommand");
      assert.isTrue(remote.request.failedOnly);
      assert.deepEqual(remote.origin, Option.some("https://usine.example"));
      for (const invalid of [
        ["api", "42"],
        ["a/b", "0"],
        ["a/b", "2.5"],
        ["a/b", "12", "--unknown"],
      ]) {
        const error = yield* Effect.flip(parseCli(["rerun-workflow", ...invalid], noEnvironment));
        assert.equal(error._tag, "CliUsageError");
      }
    }),
  );
  it.effect("parses usine mcp for the local instance and for a remote origin", () =>
    Effect.gen(function* () {
      const local = yield* parseCli(["mcp"], noEnvironment);
      assert(local._tag === "McpCommand");
      assert.isTrue(Option.isNone(local.origin));
      const remote = yield* parseCli(["mcp", "--origin", "https://usine.example/"], noEnvironment);
      assert(remote._tag === "McpCommand");
      assert.deepEqual(remote.origin, Option.some("https://usine.example"));
      const inline = yield* parseCli(["mcp", "--origin=https://usine.example"], noEnvironment);
      assert(inline._tag === "McpCommand");
      assert.deepEqual(inline.origin, Option.some("https://usine.example"));
      for (const args of [
        ["mcp", "--origin"],
        ["mcp", "extra"],
        ["mcp", "--origin", "ftp://x"],
      ])
        assert.equal(
          (yield* parseCli(args, noEnvironment).pipe(Effect.flip))._tag,
          "CliUsageError",
          args.join(" "),
        );
      assert.include(CLI_USAGE, "usine mcp [--origin <url>]");
    }),
  );
  it.effect("parses usine computer with its harness paths, and refuses other values", () =>
    Effect.gen(function* () {
      const plain = yield* parseCli(["computer", "https://usine.example/"], noEnvironment);
      assert(plain._tag === "ComputerCommand");
      assert.strictEqual(plain.origin, "https://usine.example");
      assert.strictEqual(plain.binaries.size, 0);
      assert.isTrue(Option.isNone(plain.name));

      const full = yield* parseCli(
        [
          "computer",
          "http://127.0.0.1:4848",
          "--name=Laptop",
          "--claude",
          "/opt/claude",
          "--codex",
          "/opt/codex",
          "--data",
          "/tmp/usine",
          "--id",
          "11111111-1111-4111-8111-111111111111",
        ],
        noEnvironment,
      );
      assert(full._tag === "ComputerCommand");
      assert.deepStrictEqual(Option.getOrNull(full.name), ComputerName.make("Laptop"));
      assert.deepStrictEqual(
        [...full.binaries],
        [
          ["claude", "/opt/claude"],
          ["codex", "/opt/codex"],
        ],
      );
      assert.strictEqual(Option.getOrNull(full.data), "/tmp/usine");

      assert.isFalse(full.report);
      const reporting = yield* parseCli(
        ["computer", "https://usine.example", "--report", "--name", "Laptop"],
        noEnvironment,
      );
      assert(reporting._tag === "ComputerCommand" && reporting.report);
      assert.deepStrictEqual(Option.getOrNull(reporting.name), ComputerName.make("Laptop"));

      const named = yield* parseCli(
        ["computer", "https://usine.example", "--name", "--report", "--report"],
        noEnvironment,
      );
      assert(named._tag === "ComputerCommand" && named.report);
      assert.deepStrictEqual(Option.getOrNull(named.name), ComputerName.make("--report"));

      const signIn = yield* parseCli(
        ["computer", "sign-in", "claude", "--claude", "/opt/claude"],
        noEnvironment,
      );
      assert(signIn._tag === "ComputerSignInCommand");
      assert.strictEqual(signIn.harness, "claude");
      assert.deepStrictEqual([...signIn.binaries], [["claude", "/opt/claude"]]);

      for (const invalid of [
        [],
        ["sign-in"],
        ["sign-in", "gemini"],
        ["check", "--name", "Laptop"],
        ["usine.example"],
        ["https://usine.example/path"],
        ["https://usine.example", "https://other.example"],
        ["https://usine.example", "--name"],
        ["https://usine.example", "--id", "my laptop"],
        ["https://usine.example", "--token", "secret"],
        ["https://usine.example", "--name", "Laptop", "--name", "Studio"],
        ["https://usine.example", "--id=laptop", "--id", "studio"],
        ["https://usine.example", "--report", "--report"],
        ["check", "--report"],
      ])
        assert.strictEqual(
          (yield* parseCli(["computer", ...invalid], noEnvironment).pipe(Effect.flip))._tag,
          "CliUsageError",
          invalid.join(" "),
        );
    }),
  );

  it.live("parses provider login and logout independently of server settings", () =>
    Effect.gen(function* () {
      const login = yield* parseCli(
        ["login", "chatgpt", "--api-key", "--target", "gateway"],
        noEnvironment,
      );
      assert(login._tag === "ProviderCommand");
      assert.equal(login.mode, "api-key");
      assert.deepEqual(login.target, Option.some("gateway"));
      const logout = yield* parseCli(["logout", "claude"], noEnvironment);
      assert(logout._tag === "ProviderCommand");
      assert.equal(logout.action, "logout");
      assert.equal(logout.provider, "claude");
    }),
  );
  it.live.each([
    ["config", "export", ""],
    ["config", "import", "folder", "--message"],
    ["config", "edit", "unknown", "name"],
    ["config", "log", "agent"],
  ])("rejects malformed configuration operands: %j", (args) =>
    Effect.gen(function* () {
      const failure = yield* parseCli(args, noEnvironment).pipe(Effect.flip);
      assert.instanceOf(failure, CliUsageError);
    }),
  );

  it.live("parses backup independently of server settings and provides help", () =>
    Effect.gen(function* () {
      const command = yield* parseCli(["backup", "evidence.sqlite"], {
        ...noEnvironment,
        port: Option.some("invalid"),
      });
      assert(command._tag === "BackupCommand");
      assert.strictEqual(command.output, "evidence.sqlite");
      assert.strictEqual(
        (yield* parseCli(["backup", "--help"], noEnvironment))._tag,
        "HelpCommand",
      );
    }),
  );

  it.live("parses Run export flags independently of server settings", () =>
    Effect.gen(function* () {
      const environment = { ...noEnvironment, port: Option.some("invalid-server-port") };
      const command = yield* parseCli(["export-run", "run/1", "-o", "evidence.json"], environment);
      assert(command._tag === "ExportRunCommand");
      assert.strictEqual(command.runId, "run/1");
      assert.deepStrictEqual(command.output, Option.some("evidence.json"));
    }),
  );

  it.live("parses the lifecycle commands with their timeout, wait, and check flags", () =>
    Effect.gen(function* () {
      const parse = (args: ReadonlyArray<string>) =>
        parseCli(args, { ...noEnvironment, port: Option.some("invalid") });
      const status = yield* parse(["status"]);
      const stop = yield* parse(["stop"]);
      const restart = yield* parse(["restart", "--timeout", "30", "--wait"]);
      const upgrade = yield* parse(["upgrade", "0.4.0", "--check", "--timeout=5"]);
      const latest = yield* parse(["upgrade"]);
      const detached = yield* parseCli(["up", "--detach"], noEnvironment);

      assert.strictEqual(status._tag, "StatusCommand");
      assert(stop._tag === "StopCommand");
      assert.deepStrictEqual(stop.options.timeout, Option.none());
      assert.isFalse(stop.options.wait);
      assert(restart._tag === "RestartCommand");
      assert.deepStrictEqual(restart.options.timeout, Option.some(Duration.seconds(30)));
      assert.isTrue(restart.options.wait);
      assert(upgrade._tag === "UpgradeCommand");
      assert.deepStrictEqual(upgrade.version, Option.some("0.4.0"));
      assert.isTrue(upgrade.check);
      const next = yield* parse(["upgrade", "--channel", "next"]);
      assert(next._tag === "UpgradeCommand");
      assert.deepStrictEqual(next.version, Option.some("next"));
      assert.deepStrictEqual(upgrade.options.timeout, Option.some(Duration.seconds(5)));
      assert(latest._tag === "UpgradeCommand");
      assert.deepStrictEqual(latest.version, Option.none());
      assert(detached._tag === "UpCommand");
      assert.isTrue(detached.detach);
      for (const command of ["status", "stop", "restart", "upgrade"]) {
        assert.strictEqual((yield* parse([command, "--help"]))._tag, "HelpCommand");
      }
    }),
  );

  it.live("parses usine replace-github-app without arguments", () =>
    Effect.gen(function* () {
      const command = yield* parseCli(["replace-github-app"], {
        ...noEnvironment,
        port: Option.some("invalid"),
      });
      assert.strictEqual(command._tag, "ReplaceGitHubAppCommand");
      const help = yield* parseCli(["replace-github-app", "--help"], noEnvironment);
      assert.strictEqual(help._tag, "HelpCommand");
      for (const args of [
        ["replace-github-app", "extra"],
        ["replace-github-app", "--force"],
      ]) {
        const error = yield* parseCli(args, noEnvironment).pipe(Effect.flip);
        assert.instanceOf(error, CliUsageError, args.join(" "));
      }
      assert.include(CLI_USAGE, "usine replace-github-app");
    }),
  );

  it.live("refuses to replace the GitHub App while usine runs in the instance folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "usine-replace-" });
      const directory = InstanceDirectory.make(folder);
      const secrets = `${directory}/${GITHUB_APP_SECRETS_PATH}`;
      yield* fs.makeDirectory(`${directory}/.usine`);
      yield* fs.writeFileString(secrets, "{}", { mode: 0o600 });
      const replace = replaceGitHubApp(directory).pipe(Effect.flip);
      const refused = yield* Effect.scoped(
        Effect.gen(function* () {
          const startedAt = yield* DateTime.now;
          yield* holdInstance(
            directory,
            InstanceRecord.make({
              pid: ProcessId.make(process.pid),
              version: "0.3.0",
              startedAt,
              launch: InstanceLaunch.make({
                node: process.execPath,
                nodeOptions: [],
                script: "usine",
                port: Port.make(7_340),
                logLevel: "Info",
                allowVolatileInstance: true,
              }),
            }),
          );
          return yield* replace;
        }),
      );
      assert.instanceOf(refused, ReplaceAppError);
      assert.strictEqual(refused.reason, "running");
      assert.strictEqual(
        refused.message,
        `usine is running in ${directory}. Stop it with usine stop, then run usine replace-github-app again.`,
      );
      const kept = yield* fs.readFileString(secrets);
      assert.strictEqual(kept, "{}");
      // Stopped, it moves the file aside and removes the App creation marker.
      yield* fs.writeFileString(`${directory}/.usine/github-app-setup`, "App creation started\n");
      yield* replaceGitHubApp(directory);
      const names = yield* fs.readDirectory(`${directory}/.usine`);
      assert.isFalse(names.includes("github-app.json"));
      assert.isFalse(names.includes("github-app-setup"));
      assert.lengthOf(
        names.filter((name) => /^github-app\.replaced-\d{8}T\d{6}Z\.json$/u.test(name)),
        1,
      );
      const missing = yield* replace;
      assert.instanceOf(missing, ReplaceAppError);
      assert.strictEqual(missing.message, `No GitHub App credentials in ${secrets}.`);
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))]),
    ),
  );

  it.effect("names an unknown option first, and says that --force was removed", () =>
    Effect.gen(function* () {
      const lines = (args: ReadonlyArray<string>) =>
        parseCli(args, noEnvironment).pipe(
          Effect.flip,
          Effect.map((error) => failureMessage(error).split("\n")),
        );
      for (const command of ["stop", "restart", "upgrade"]) {
        const [first, second, ...rest] = yield* lines([command, "--force"]);
        assert.strictEqual(first, "Unknown option --force");
        assert.strictEqual(second, "The --force option was removed. Use --wait or no option.");
        assert.include(rest.join("\n"), CLI_USAGE);
      }
      for (const command of ["up", "stop"]) {
        const [first, ...rest] = yield* lines([command, "--nope"]);
        assert.strictEqual(first, "Unknown option --nope");
        assert.notInclude(rest.join("\n"), "was removed");
        assert.include(rest.join("\n"), CLI_USAGE);
      }
    }),
  );

  for (const args of [
    ["status", "--nope"],
    ["backup", "evidence.sqlite", "--nope"],
    ["sign-in-link", "--nope"],
  ])
    it.effect(`names an unknown option of usine ${args[0]}`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(parseCli(args, noEnvironment));
        assert.strictEqual(failureMessage(error), `Unknown option --nope\n\n${CLI_USAGE}`);
      }),
    );

  it.live("checks the Node.js version before it loads a module that needs node:sqlite", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped();
      // Gives the process an old version, and fails the load of the program as that version does.
      const preload = `${directory}/old-node.mjs`;
      yield* fs.writeFileString(
        preload,
        `import { registerHooks } from "node:module";
Object.defineProperty(process.versions, "node", { value: "22.12.0" });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "node:sqlite") throw new Error("No such built-in module: node:sqlite");
    return next(specifier, context);
  },
});
`,
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["--import", preload, CLI, "stop"], {
          cwd: directory,
        }),
      );
      const [output, exitCode] = yield* Effect.all(
        [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(output, "usine needs Node.js 22.22 or later; this is 22.12.0.\n");
      assert.strictEqual(exitCode, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("rejects a lifecycle timeout of zero seconds", () =>
    Effect.gen(function* () {
      const error = yield* parseCli(["restart", "--timeout", "0"], noEnvironment).pipe(Effect.flip);
      assert.instanceOf(error, CliUsageError);
    }),
  );

  it("recognises instance folders under temp roots and leaves others alone", () => {
    const roots = volatileRoots(Option.some("/var/folders/ab/T"));
    assert(roots.includes("/tmp"));
    assert(roots.includes("/private/tmp"));
    assert(roots.includes("/var/folders/ab/T"));
    assert.deepStrictEqual(
      volatileRoot("/private/tmp/usine-factory", roots),
      Option.some("/private/tmp"),
    );
    volatileRoot("/var/folders/ab/T/x/y", roots).pipe(Option.isSome, assert);
    assert.deepStrictEqual(
      volatileRoot("/private/var/folders/ab/T/usine-factory", roots),
      Option.some("/private/var/folders"),
    );
    assert.deepStrictEqual(volatileRoot("/tmp", roots), Option.some("/tmp"));
    assert.deepStrictEqual(volatileRoot("/tmpfiles/usine", roots), Option.none());
    assert.deepStrictEqual(volatileRoot("/Users/me/Code/usine-factory", roots), Option.none());
  });

  it.live("parses help, version, flag ports, and the environment fallback", () =>
    Effect.gen(function* () {
      const help = yield* parseCli(["--help"], noEnvironment);
      const upHelp = yield* parseCli(["up", "-h"], noEnvironment);
      const version = yield* parseCli(["--version"], noEnvironment);
      const flagged = yield* parseCli(["up", "--port", "8123"], {
        ...noEnvironment,
        port: Option.some("9000"),
      });
      const environment = yield* parseCli(["up"], { ...noEnvironment, port: Option.some("8124") });

      assert.strictEqual(help._tag, "HelpCommand");
      assert.strictEqual(upHelp._tag, "HelpCommand");
      assert.strictEqual(version._tag, "VersionCommand");
      assert.strictEqual(flagged._tag, "UpCommand");
      assert.strictEqual(flagged._tag === "UpCommand" ? flagged.port : 0, 8_123);
      assert.strictEqual(environment._tag, "UpCommand");
      assert.strictEqual(environment._tag === "UpCommand" ? environment.port : 0, 8_124);
      assert.match(CLI_USAGE, /usine up \[--port <port>\]/);
    }),
  );

  it.live("rejects invalid ports at the CLI boundary", () =>
    Effect.gen(function* () {
      const flagError = yield* parseCli(["up", "--port", "70000"], noEnvironment).pipe(Effect.flip);
      const environmentError = yield* parseCli(["up"], {
        ...noEnvironment,
        port: Option.some("not-a-port"),
      }).pipe(Effect.flip);
      const matchesFlagError = Schema.is(CliUsageError)(flagError);
      assert(matchesFlagError);
      assert.match(flagError.message, /between 1 and 65535/);
      const matchesEnvironmentError = Schema.is(CliUsageError)(environmentError);
      assert(matchesEnvironmentError);
      assert.match(environmentError.message, /^USINE_PORT/);
    }),
  );

  it.live(
    "reads the UI origin from the flag, then the environment, and refuses a URL with a path or another scheme",
    () =>
      Effect.gen(function* () {
        const origin = (args: ReadonlyArray<string>, environment = Option.none<string>()) =>
          Effect.gen(function* () {
            const command = yield* parseCli(["up", ...args], {
              ...noEnvironment,
              origin: environment,
            });
            assert(command._tag === "UpCommand");
            return command.origin;
          });
        const serve = "https://usine-orchestrator.tail1234.ts.net";
        const actual7 = yield* origin([]);
        assert.deepStrictEqual(actual7, Option.none());
        const actual8 = yield* origin([], Option.some(serve));
        assert.deepStrictEqual(actual8, Option.some(serve));
        // As a browser writes it in the Origin header: no slash, no default port, and lower case.
        const actual9 = yield* origin(
          ["--origin", "https://Usine-Orchestrator.tail1234.ts.net:443/"],
          Option.some("https://other.tail1234.ts.net"),
        );
        assert.deepStrictEqual(actual9, Option.some(serve));
        const actual10 = yield* origin(["--origin=http://127.0.0.1:8080"]);
        assert.deepStrictEqual(actual10, Option.some("http://127.0.0.1:8080"));
        for (const value of [
          "usine-orchestrator.tail1234.ts.net",
          `${serve}/ui`,
          `${serve}/?tab=runs`,
          "https://operator@usine-orchestrator.tail1234.ts.net",
          "ftp://usine-orchestrator.tail1234.ts.net",
          "file:///home/usine",
          "http://100.64.0.20:8080",
        ]) {
          const error = yield* parseCli(["up", "--origin", value], noEnvironment).pipe(Effect.flip);
          assert(Schema.is(CliUsageError)(error), value);
          assert.match(error.message, /^--origin must be the http or https URL of the UI/u);
        }
        const environmentError = yield* parseCli(["up"], {
          ...noEnvironment,
          origin: Option.some(`${serve}/ui`),
        }).pipe(Effect.flip);
        const matchesEnvironmentError = Schema.is(CliUsageError)(environmentError);
        assert(matchesEnvironmentError);
        assert.match(environmentError.message, /^USINE_ORIGIN/u);
      }),
  );

  it.live("names the requested host and how to change it when the address is unavailable", () =>
    Effect.gen(function* () {
      const host = Host.make("192.0.2.123");
      const error = yield* listenForStartup(Port.make(7331), "test", host).pipe(
        Effect.flip,
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      );
      const message = failureMessage(error);
      assert.include(message, "could not listen on 192.0.2.123:7331");
      assert.include(message, "--host");
    }),
  );

  it.live("refuses a port another process listens on and names that process", () =>
    Effect.gen(function* () {
      const port = yield* freePort;
      const listener = createServer();
      yield* Effect.callback<void>((resume) => {
        const resolve = (value: void) => resume(Effect.succeed(value));
        listener.listen({ host: SERVER_HOST, port }, resolve);
      });

      const refused = yield* listenForStartup(port, "test").pipe(
        Effect.flip,
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      );
      const matchesRefused = Schema.is(PortInUseError)(refused);
      assert(matchesRefused);
      assert.deepStrictEqual(refused.holder, Option.some(process.pid));

      yield* Effect.callback<void>((resume) => {
        const resolve = () => resume(Effect.void);
        listener.close(resolve);
      });
      yield* listenForStartup(port, "test").pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    }),
  );

  it.live("bounds a browser opener that never exits and configures forced cleanup", () =>
    Effect.gen(function* () {
      let observed: ChildProcess.Command | undefined;
      const hangingSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          observed = command;
          return Effect.never;
        }),
      );
      const error = yield* openBrowser("http://127.0.0.1:7331", "10 millis").pipe(
        Effect.provide(hangingSpawner),
        Effect.flip,
      );

      const matchesError = Schema.is(BrowserOpenError)(error);
      assert(matchesError);
      assert(observed !== undefined && observed._tag === "StandardCommand");
      assert.strictEqual(observed.options.detached, false);
      assert.strictEqual(observed.options.forceKillAfter, "1 second");
      assert.strictEqual(observed.options.stdin, "ignore");
      assert.strictEqual(observed.options.stdout, "ignore");
      assert.strictEqual(observed.options.stderr, "ignore");
    }),
  );
});

it.effect("checks site boundaries and requires HTTPS away from loopback", () =>
  Effect.gen(function* () {
    for (const args of [
      [],
      ["--origin", "http://127.0.0.1:7331"],
      ["--origin", "http://10.0.0.5:7331"],
    ]) {
      const host = ["up", "--host", "0.0.0.0", ...args];
      const refused = yield* parseCli(host, noEnvironment).pipe(Effect.flip);
      assert.include(refused.message, "--allow-insecure-http");
      const insecure = yield* parseCli([...host, "--allow-insecure-http"], noEnvironment);
      assert(insecure._tag === "UpCommand" && insecure.allowInsecureHttp);
    }
    const scoped = yield* parseCli(["up", "--host", "fe80::1%eth0"], noEnvironment).pipe(
      Effect.flip,
    );
    assert.include(scoped.message, "zone ID");
    const mixed = yield* parseCli(
      ["up", "--origin", "http://localhost:7331", "--ui-url", "https://localhost:5174"],
      noEnvironment,
    ).pipe(Effect.flip);
    assert.include(mixed.message, "session cookie");
    const args = ["up", "--no-web", "--origin", "https://usine.example.test", "--ui-url"];
    const ok = yield* parseCli([...args, "https://app.example.test"], noEnvironment);
    assert(ok._tag === "UpCommand" && ok.noWeb);
    assert.deepEqual(ok.uiUrl, Option.some("https://app.example.test"));
    const mismatch = yield* parseCli([...args, "https://app.other.test"], noEnvironment).pipe(
      Effect.flip,
    );
    assert.match(mismatch.message, /app.other.test.*usine.example.test.*session cookie/u);
    const conflict = yield* parseCli(["up", "--web", "ui", "--no-web"], noEnvironment).pipe(
      Effect.flip,
    );
    assert.include(conflict.message, "--web");
  }),
);

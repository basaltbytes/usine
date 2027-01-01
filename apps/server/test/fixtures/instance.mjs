// A stand-in for `usine up` that holds the instance like the real one: it parses its arguments as
// `usine up` does, writes the instance record, listens with HTTP 503 for every request until it
// has started, hands over on the first SIGTERM, and then answers GET /api/version,
// /api/views/navigation, and /api/views/configuration. It reads the runs to list from
// `fixture-runs.json` in its working directory, and a gateway admin token variable from
// `fixture-gateway-env`. As it exits, it leaves the count of the attempts that `fixture-runs.json`
// then has as running. While `fixture-handover` contains `never`, only a second signal
// ends its handover. If `fixture-close` contains `never`, its runtime scope never closes, so only
// SIGKILL stops it. If `fixture-startup` contains
// `<lines> <milliseconds>`, it logs that many lines at that interval before it starts; if it
// contains `never`, it never starts; if it contains `fail`, it answers a request with HTTP 503,
// then exits with status 1 a second later, before it writes the admin token, as a failed migration
// does. If its port is busy, it holds the instance for two more seconds and then exits with status
// 1, as `usine up` does while it looks up the process that has the port. If
// `fixture-unit` contains a systemd service name, it records that a service by that name runs it.
// If `fixture-older` exists, it answers HTTP 404 for the views, leaves no count, and doesn't record
// whether it answers, as a release from before them does. If `fixture-unrecorded` exists, it holds
// the instance with only `.usine/instance.pid`, without a record. It reports the version in
// `USINE_FIXTURE_VERSION`, which an entry point that imports it can set. If `fixture-version-answer`
// exists, GET /api/version answers its content instead, while the record keeps the version.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { RunReader } from "@usine/engine/run-reader";
import { Console, DateTime, Deferred, Duration, Effect, Option } from "effect";
import { parseCli } from "../../src/cli.ts";
import { holdInstance } from "../../src/instance/lock.ts";
import { InstanceRecord, ProcessId, currentLaunch } from "../../src/instance/record.ts";
import { LaunchdService } from "../../src/instance/launchd.ts";
import { leaveUnfinished } from "../../src/instance/unfinished.ts";
import { SystemdUnit } from "../../src/instance/systemd.ts";
import { withGracefulShutdown } from "../../src/shutdown.ts";
import { takeStopRequests } from "../../src/input-requests.ts";

const directory = process.cwd();
const version = process.env.USINE_FIXTURE_VERSION ?? "0.0.0-fixture";
const fixtureFile = (name) => join(directory, name);
const older = () => existsSync(fixtureFile("fixture-older"));
const unrecorded = () => existsSync(fixtureFile("fixture-unrecorded"));
const runs = () =>
  existsSync(fixtureFile("fixture-runs.json"))
    ? JSON.parse(readFileSync(fixtureFile("fixture-runs.json"), "utf8"))
    : [];
// The fixture reads only the attempts of the listed runs.
const reader = {
  list: () =>
    Effect.sync(() =>
      runs().map(({ id, state }) => ({
        run: { id },
        attempts: [{ outcome: state === "Running" ? Option.none() : Option.some(state) }],
      })),
    ),
};
const never = (name) =>
  existsSync(fixtureFile(name)) && readFileSync(fixtureFile(name), "utf8").trim() === "never";
const startupPlan = () =>
  existsSync(fixtureFile("fixture-startup"))
    ? readFileSync(fixtureFile("fixture-startup"), "utf8").trim()
    : "";
const startup = () => {
  const plan = startupPlan();
  if (plan === "never") return Effect.never;
  const [lines, milliseconds] = plan === "" ? [0, 0] : plan.split(" ").map(Number);
  return Effect.forEach(
    Array.from({ length: lines }, (_, line) => line + 1),
    (line) =>
      Effect.sleep(milliseconds).pipe(
        Effect.andThen(Console.log(`fixture reconciled checkout ${line}`)),
      ),
    { discard: true },
  );
};
const systemdUnit = () =>
  existsSync(fixtureFile("fixture-unit"))
    ? Option.some(SystemdUnit.make(readFileSync(fixtureFile("fixture-unit"), "utf8").trim()))
    : Option.none();
const workers = () =>
  existsSync(fixtureFile("fixture-gateway-env"))
    ? [
        {
          gateway: {
            adminTokenEnv: readFileSync(fixtureFile("fixture-gateway-env"), "utf8").trim(),
          },
        },
      ]
    : [{ gateway: null }];

const responses = {
  "/api/views/navigation": () => ({
    _tag: "Ready",
    projects: [{ runs: runs() }],
    loops: [],
    needsYou: [],
  }),
  "/api/views/configuration": () => ({ workers: workers() }),
};

const listen = (port, started, answered) =>
  Effect.acquireRelease(
    Effect.callback((resume) => {
      const server = createServer((request, response) => {
        if (!started.value) {
          response.writeHead(503, { connection: "close", "retry-after": "1" }).end();
          Deferred.doneUnsafe(answered, Effect.void);
          return;
        }
        if (request.url === "/api/version") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            existsSync(fixtureFile("fixture-version-answer"))
              ? readFileSync(fixtureFile("fixture-version-answer"), "utf8")
              : JSON.stringify(version),
          );
          return;
        }
        if (request.headers.authorization !== `Bearer ${"l".repeat(43)}`) {
          response.writeHead(401).end();
          return;
        }
        const body = older() ? undefined : responses[request.url];
        if (body === undefined) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(body()));
      });
      server.once("error", () =>
        resume(
          Effect.sleep("2 seconds").pipe(
            Effect.andThen(Effect.die(new Error(`fixture port ${port} is busy`))),
          ),
        ),
      );
      server.listen({ host: "127.0.0.1", port }, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.callback((resume) => server.close(() => resume(Effect.void))),
  );

const noEnvironment = {
  host: Option.none(),
  web: Option.none(),
  uiUrl: Option.none(),
  noWeb: Option.none(),
  allowInsecureHttp: Option.none(),
  port: Option.none(),
  origin: Option.none(),
  logLevel: Option.none(),
  allowVolatileInstance: Option.none(),
};

Effect.gen(function* () {
  const command = yield* parseCli(process.argv.slice(2), noEnvironment);
  if (command._tag !== "UpCommand") {
    return yield* Effect.die(new Error(`Unexpected arguments: ${process.argv}`));
  }
  const { port } = command;
  const fields = {
    pid: ProcessId.make(process.pid),
    version,
    startedAt: yield* DateTime.now,
    launch: yield* currentLaunch(command),
    systemdUnit: systemdUnit(),
    launchdService: existsSync(fixtureFile("fixture-launchd"))
      ? Option.some(
          LaunchdService.make(readFileSync(fixtureFile("fixture-launchd"), "utf8").trim()),
        )
      : Option.none(),
  };
  if (!older()) fields.answering = false;
  const record = InstanceRecord.make(fields);
  const { markAnswering } = yield* holdInstance(directory, record);
  if (unrecorded()) rmSync(join(directory, ".usine/instance.json"));
  yield* takeStopRequests;
  if (!older())
    yield* leaveUnfinished(directory, record.pid).pipe(Effect.provideService(RunReader, reader));
  const started = { value: false };
  const answered = yield* Deferred.make();
  yield* listen(port, started, answered);
  if (startupPlan() === "fail") {
    yield* Deferred.await(answered);
    yield* Effect.sleep("1 second");
    return yield* Effect.die(new Error("fixture migration failed"));
  }
  writeFileSync(join(directory, ".usine/admin-token"), "l".repeat(43), { mode: 384 });
  const requested = yield* Deferred.make();
  yield* withGracefulShutdown(
    Effect.gen(function* () {
      yield* startup();
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => (never("fixture-close") ? Effect.never : Effect.void)),
      );
      yield* Console.log(`fixture listening on ${port}`);
      if (!older() && !unrecorded()) yield* markAnswering();
      started.value = true;
      return {
        running: Effect.never,
        handover: Effect.sleep("50 millis").pipe(
          Effect.repeat({ while: () => never("fixture-handover") }),
        ),
      };
    }),
    requested,
    Effect.succeed(Duration.infinity),
  );
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);

import { NodeStdio, NodeWS } from "@effect/platform-node";
import { agentView } from "@usine/api/computer/agents";
import { LINK_MAX_DOWNLOADS, LINK_MAX_FRAME_BYTES } from "@usine/api/computer/link";
import { harnessesLive } from "@usine/agents/harness/node";
import { Harness } from "@usine/core/agent/brain";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { hostLoginLockLayer } from "@usine/executor/host-login-lock";
import {
  computerEnvironment,
  directoryName,
  type DownloadLimits,
  makeComputerSeats,
  makeSourceDownloads,
} from "@usine/executor/supervisor";
import {
  ByteSize,
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import { hostname } from "node:os";
import { packageVersion } from "../cli.ts";
import type { ServerOrigin } from "../deployment.ts";
import type { ComputerCheckCommand, ComputerCommand, ComputerSignInCommand } from "./command.ts";
import { ComputerStartError } from "./errors.ts";
import { homeFolders } from "./home.ts";
import { instanceAt } from "./instance.ts";
import { keepLinked } from "./link.ts";
import { writeAgents, type WriteReport, writeReport } from "./report.ts";

/** Reads the token from the first line of standard input, so it never shows in a process list. */
const readToken = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal)
    yield* Effect.logInfo("Enter the instance token on standard input");
  const line = yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.mapError(({ message }) =>
      ComputerStartError.make({ message: `Can't read the instance token: ${message}` }),
    ),
  );
  const token = Option.filter(
    Option.map(line, (text) => text.trim()),
    (text) => text !== "",
  );
  if (Option.isNone(token))
    return yield* ComputerStartError.make({
      message: "Pass the instance token on standard input. Run usine sign-in to create one.",
    });
  return Redacted.make(token.value);
});

/** Ends when standard input closes, as it does when the app that started the command is gone. */
const inputClosed = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  yield* stdio.stdin.pipe(
    Stream.runDrain,
    Effect.catch((error) =>
      Effect.logWarning("Standard input failed, which counts as closed", {
        errorTag: error._tag,
        reason: error.message,
      }),
    ),
  );
  yield* Effect.logInfo("Standard input closed. Stopping usine computer");
});

const ComputerIdFromText = Schema.Trim.pipe(Schema.decodeTo(ComputerId));

/** Returns the ID in the data folder, or writes a new one there. */
const storedId = Effect.fn("Computer.id")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(file)) {
    const text = yield* fs.readFileString(file);
    return yield* Schema.decodeEffect(ComputerIdFromText)(text);
  }
  const random = yield* SecureRandom.SecureRandom;
  const uuid = yield* random.uuidV4();
  yield* fs.writeFileString(file, `${uuid}\n`);
  yield* Effect.logInfo("Created the ID of this computer", { computer: uuid });
  return ComputerId.make(uuid);
});

const hostName = Effect.sync(() =>
  Schema.decodeOption(ComputerName)(
    hostname()
      .replace(/\.local$/u, "")
      .slice(0, 100),
  ).pipe(Option.getOrElse(() => ComputerName.make("Computer"))),
);

/** The folder for the files of the instance at `origin`, whose scheme, host, and port name it. */
export const dataFolder = (home: string, origin: ServerOrigin) =>
  `${home}/.usine/computer/${directoryName(origin)}`;

/** What one source of an instance can take on this computer. */
const SOURCE_LIMITS: DownloadLimits = {
  archive: ByteSize.gibibytes(1),
  tree: ByteSize.gibibytes(4),
  concurrency: LINK_MAX_DOWNLOADS,
};

/** Opens WebSockets that refuse a frame larger than a link's. */
export const webSocketConstructorLayer = Layer.succeed(Socket.WebSocketConstructor)((
  url,
  options,
) => {
  const { protocols, headers } =
    Predicate.isString(options) || Array.isArray(options)
      ? { protocols: options, headers: {} }
      : { protocols: options?.protocols, headers: options?.headers ?? {} };
  return new NodeWS.WebSocket(url, protocols, { headers, maxPayload: LINK_MAX_FRAME_BYTES });
});

/**
 * Runs `usine computer`: keeps this computer's link to the instance open, and runs the supervisor
 * turns of its member with the Claude Code or Codex sign-in that is here. It ends when the instance
 * refuses the token, removes the computer, or speaks another protocol version.
 */
export const computerCommand = Effect.fnUntraced(
  function* (command: ComputerCommand) {
    const { origin } = command;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const token = yield* readToken;
    const version = yield* packageVersion();
    const home = yield* Config.String("HOME").pipe(Effect.orDie);
    // Each instance has its own folder, since conversations and computers are the instance's.
    const root = Option.match(command.data, {
      onNone: () => dataFolder(home, origin),
      onSome: (directory) => path.resolve(directory),
    });
    const id = yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(
        Option.match(command.id, {
          onNone: () => storedId(path.join(root, "id")),
          onSome: Effect.succeed,
        }),
      ),
      Effect.mapError(({ message }) =>
        ComputerStartError.make({ message: `Can't use the data folder ${root}: ${message}` }),
      ),
    );
    const name = yield* Option.match(command.name, {
      onNone: () => hostName,
      onSome: Effect.succeed,
    });
    yield* Effect.logInfo("Starting usine computer", { origin, computer: id, name, data: root });
    const report: WriteReport = command.report ? writeReport : () => Effect.void;
    const instance = yield* instanceAt(origin, token);
    const seats = yield* makeComputerSeats({ root, binaries: command.binaries }).pipe(
      Effect.mapError(({ message }) =>
        ComputerStartError.make({ message: `Can't use the harness binaries: ${message}` }),
      ),
    );
    const downloads = yield* makeSourceDownloads(
      path.join(root, "sources"),
      instance.sources(id),
      SOURCE_LIMITS,
    );
    const homes = yield* homeFolders(home);
    const linked = keepLinked(
      { origin, token, id, name, version },
      { seats, downloads, instance, homes },
      instance,
      report,
    ).pipe(
      Effect.tapErrorTag("ComputerLinkEnded", ({ reason, message }) =>
        report({ _tag: "Ended", reason, message }),
      ),
    );
    return yield* command.report ? Effect.raceFirst(linked, inputClosed) : linked;
  },
  Effect.scoped,
  Effect.provide([
    harnessesLive.pipe(Layer.provideMerge(hostLoginLockLayer)),
    NodeStdio.layer,
    webSocketConstructorLayer,
  ]),
);

/** The folder of a command that serves no instance. */
const localFolder = Effect.fnUntraced(function* (data: Option.Option<string>) {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Effect.orDie);
  return Option.match(data, {
    onNone: () => `${home}/.usine/computer/check`,
    onSome: (directory) => path.resolve(directory),
  });
});

/**
 * Runs `usine computer check`: writes what the checks of a link find about each harness here to
 * standard output, as one line of JSON. It calls no model and needs no instance.
 */
export const computerCheckCommand = Effect.fn("Computer.check")(
  function* ({ data, binaries }: ComputerCheckCommand) {
    yield* Effect.annotateCurrentSpan({ ownBinaries: [...binaries.keys()].join(", ") });
    const root = yield* localFolder(data);
    const seats = yield* makeComputerSeats({ root, binaries }).pipe(
      Effect.mapError(({ message }) =>
        ComputerStartError.make({ message: `Can't check the harnesses: ${message}` }),
      ),
    );
    const reports = yield* seats.inspect;
    const agents = yield* Effect.forEach(reports, (report) =>
      Effect.map(seats.binaryOf(report.harness), (path) => ({
        ...agentView(report),
        path: Option.getOrNull(path),
      })),
    );
    yield* Effect.logInfo("Checked the agents on this computer", {
      agents: agents.map(({ harness, line }) => `${harness}: ${line}`).join(", "),
    });
    yield* writeAgents(agents);
  },
  Effect.scoped,
  Effect.provide([harnessesLive.pipe(Layer.provideMerge(hostLoginLockLayer))]),
);

const SIGN_IN_ARGUMENTS = { claude: ["auth", "login"], codex: ["login"] } as const;

/**
 * Runs `usine computer sign-in`: starts the harness's own sign-in with the binary that a link uses,
 * in this terminal. The harness opens the browser and stores the sign-in. Ending the command ends
 * the sign-in.
 */
export const computerSignInCommand = Effect.fn("Computer.signIn")(function* ({
  harness,
  data,
  binaries,
}: ComputerSignInCommand) {
  yield* Effect.annotateCurrentSpan({ harness, ownBinary: binaries.has(Harness.make(harness)) });
  const failed = (reason: string) =>
    ComputerStartError.make({ message: `Can't sign in to ${harness}: ${reason}` });
  const root = yield* localFolder(data);
  const environment = yield* computerEnvironment({ root, binaries }).pipe(
    Effect.mapError(({ message }) => failed(message)),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(harness, SIGN_IN_ARGUMENTS[harness], {
        // The harness finds the member's browser with variables that a turn doesn't get.
        env: { PATH: environment.PATH },
        extendEnv: true,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(({ message }) => failed(message)));
  if (code !== 0) return yield* failed(`${harness} exited with code ${code}`);
}, Effect.scoped);

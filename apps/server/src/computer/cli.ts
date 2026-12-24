import { NodeStdio, NodeWS } from "@effect/platform-node";
import { harnessesLive } from "@usine/agents/harness/node";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { hostLoginLockLayer } from "@usine/executor/host-login-lock";
import { makeComputerSeats, makeSourceDownloads } from "@usine/executor/supervisor";
import {
  type Brand,
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { hostname } from "node:os";
import { type ComputerCommand, packageVersion } from "../cli.ts";
import { makeInstance } from "./instance.ts";
import { keepLinked } from "./link.ts";

/** `usine computer` can't start. */
export class ComputerStartError extends Schema.TaggedError<
  ComputerStartError,
  Brand.Brand<"@usine/server/computer/cli/ComputerStartError">
>("@usine/server/ComputerStartError")("ComputerStartError", { message: Schema.NonEmptyString }) {}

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
      onNone: () =>
        path.join(home, ".usine", "computer", new URL(origin).host.replaceAll(/[^\w.-]/gu, "_")),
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
    const instance = yield* makeInstance(origin, token);
    const seats = yield* makeComputerSeats({ root, binaries: command.binaries }).pipe(
      Effect.mapError(({ message }) =>
        ComputerStartError.make({ message: `Can't use the harness binaries: ${message}` }),
      ),
    );
    const downloads = yield* makeSourceDownloads(path.join(root, "sources"), instance.sources(id));
    return yield* keepLinked(
      { origin, token, id, name, version },
      { seats, downloads, instance },
      instance,
    );
  },
  Effect.provide([
    harnessesLive.pipe(Layer.provideMerge(hostLoginLockLayer)),
    NodeStdio.layer,
    NodeWS.layerWebSocketConstructor,
  ]),
);

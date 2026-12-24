import { Harness } from "@usine/core/agent/brain";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { type Brand, Effect, Option, Schema } from "effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the paths of flags resolve before any service starts.
import { resolve } from "node:path";
import { ServerOrigin } from "../deployment.ts";

/** Runs the supervisor turns of a member on this computer, for the instance at `origin`. */
export class ComputerCommand extends Schema.TaggedClass<
  ComputerCommand,
  Brand.Brand<"@usine/server/computer/command/ComputerCommand">
>()("ComputerCommand", {
  origin: ServerOrigin,
  id: Schema.Option(ComputerId),
  name: Schema.Option(ComputerName),
  /** The folder for the computer's files; `None` is one per instance in the home folder. */
  data: Schema.Option(Schema.NonEmptyString),
  /** The binaries that replace those on the login shell's `PATH`. */
  binaries: Schema.ReadonlyMap(Harness, Schema.NonEmptyString),
}) {}

/** The flags of `usine computer` don't parse. */
class ComputerCommandError extends Schema.TaggedError<
  ComputerCommandError,
  Brand.Brand<"@usine/server/computer/command/ComputerCommandError">
>()("ComputerCommandError", { message: Schema.String }) {}

const invalid = (message: string) => ComputerCommandError.make({ message });

const Flag = Schema.Literals(["--id", "--name", "--data", "--claude", "--codex"]);
type Flag = typeof Flag.Type;
const isFlag = Schema.is(Flag);

/** Parses the flags of `usine computer`, as `--name value` or `--name=value`. */
export const parseComputerCommand = Effect.fn("ComputerCommand.parse")(function* (
  origin: ServerOrigin,
  flags: ReadonlyArray<string>,
) {
  const values = new Map<Flag, string>();
  for (let index = 0; index < flags.length; index += 1) {
    const [flag = "", joined] = (flags[index] ?? "").split(/=(.*)/su, 2);
    const value = joined ?? flags[(index += 1)];
    if (!isFlag(flag)) return yield* invalid(`usine computer has no option ${flag}`);
    if (value === undefined || value === "") return yield* invalid(`${flag} needs a value`);
    if (values.has(flag)) return yield* invalid(`Pass ${flag} once`);
    values.set(flag, value);
  }
  const decoded = <A>(
    flag: Flag,
    decode: (value: string) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    Effect.transposeOption(
      Option.map(Option.fromUndefinedOr(values.get(flag)), (value) =>
        decode(value).pipe(Effect.mapError(({ message }) => invalid(`${flag}: ${message}`))),
      ),
    );
  const id = yield* decoded("--id", Schema.decodeEffect(ComputerId));
  const name = yield* decoded("--name", Schema.decodeEffect(ComputerName));
  const binaries = new Map<Harness, string>();
  for (const harness of ["claude", "codex"] as const) {
    const path = values.get(`--${harness}`);
    if (path !== undefined) binaries.set(Harness.make(harness), resolve(path));
  }
  const data = Option.fromUndefinedOr(values.get("--data"));
  return ComputerCommand.make({ origin, id, name, data, binaries });
});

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
  /** Whether to write each `ComputerReport` to standard output, for the app that started it. */
  report: Schema.Boolean,
}) {}

const local = {
  /** The folder for the command's files; `None` is one in the home folder. */
  data: Schema.Option(Schema.NonEmptyString),
  /** The binaries that replace those on the login shell's `PATH`. */
  binaries: Schema.ReadonlyMap(Harness, Schema.NonEmptyString),
};

/** Checks the harnesses on this computer once, without an instance. */
export class ComputerCheckCommand extends Schema.TaggedClass<
  ComputerCheckCommand,
  Brand.Brand<"@usine/server/computer/command/ComputerCheckCommand">
>()("ComputerCheckCommand", local) {}

const SignInHarness = Schema.Literals(["claude", "codex"]);
const isSignInHarness = Schema.is(SignInHarness);

/** Runs the sign-in of a harness on this computer, as a member does in a terminal. */
export class ComputerSignInCommand extends Schema.TaggedClass<
  ComputerSignInCommand,
  Brand.Brand<"@usine/server/computer/command/ComputerSignInCommand">
>()("ComputerSignInCommand", { harness: SignInHarness, ...local }) {}

/** The flags of `usine computer` don't parse. */
export class ComputerCommandError extends Schema.TaggedError<
  ComputerCommandError,
  Brand.Brand<"@usine/server/computer/command/ComputerCommandError">
>()("ComputerCommandError", { message: Schema.String }) {}

const invalid = (message: string) => ComputerCommandError.make({ message });

const Flag = Schema.Literals(["--id", "--name", "--data", "--claude", "--codex"]);
type Flag = typeof Flag.Type;
const isFlag = Schema.is(Flag);

const REPORT = "--report";

/** Reads the values of `flags`, and refuses a flag that isn't in `accepted`. */
const readFlags = Effect.fnUntraced(function* (
  flags: ReadonlyArray<string>,
  accepted: ReadonlyArray<Flag | typeof REPORT>,
) {
  const values = new Map<Flag, string>();
  let report = false;
  for (let index = 0; index < flags.length; index += 1) {
    if (flags[index] === REPORT && accepted.includes(REPORT)) {
      if (report) return yield* invalid(`Pass ${REPORT} once`);
      report = true;
      continue;
    }
    const [flag = "", joined] = (flags[index] ?? "").split(/=(.*)/su, 2);
    const value = joined ?? flags[(index += 1)];
    if (!isFlag(flag) || !accepted.includes(flag))
      return yield* invalid(`usine computer has no option ${flag}`);
    if (value === undefined || value === "") return yield* invalid(`${flag} needs a value`);
    if (values.has(flag)) return yield* invalid(`Pass ${flag} once`);
    values.set(flag, value);
  }
  return { values, report };
});

const binariesOf = (values: ReadonlyMap<Flag, string>) => {
  const binaries = new Map<Harness, string>();
  for (const harness of ["claude", "codex"] as const) {
    const path = values.get(`--${harness}`);
    if (path !== undefined) binaries.set(Harness.make(harness), resolve(path));
  }
  return binaries;
};

const parseLocal = Effect.fnUntraced(function* (flags: ReadonlyArray<string>) {
  const { values } = yield* readFlags(flags, ["--data", "--claude", "--codex"]);
  return { data: Option.fromUndefinedOr(values.get("--data")), binaries: binariesOf(values) };
});

/** Parses the flags of `usine computer check`. */
export const parseComputerCheck = Effect.fn("ComputerCommand.parseCheck")(function* (
  flags: ReadonlyArray<string>,
) {
  const options = yield* parseLocal(flags);
  return ComputerCheckCommand.make(options);
});

/** Parses the harness and the flags of `usine computer sign-in`. */
export const parseComputerSignIn = Effect.fn("ComputerCommand.parseSignIn")(function* ([
  harness,
  ...flags
]: ReadonlyArray<string>) {
  if (!isSignInHarness(harness))
    return yield* invalid("Pass the agent to sign in to: usine computer sign-in claude|codex");
  const options = yield* parseLocal(flags);
  return ComputerSignInCommand.make({ harness, ...options });
});

/** Parses the flags of `usine computer`, as `--name value` or `--name=value`. */
export const parseComputerCommand = Effect.fn("ComputerCommand.parse")(function* (
  origin: ServerOrigin,
  flags: ReadonlyArray<string>,
) {
  const { values, report } = yield* readFlags(flags, [...Flag.literals, REPORT]);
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
  const data = Option.fromUndefinedOr(values.get("--data"));
  return ComputerCommand.make({
    origin,
    id,
    name,
    data,
    binaries: binariesOf(values),
    report,
  });
});

import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { Effect, FileSystem, Option } from "effect";
import { probeOutput } from "../../preflight/command.ts";
import type { ComputerDirectory, ProbeTarget } from "../runtime.ts";
import { codex } from "./descriptor.ts";
import { codexAuthFile, codexHome } from "./login.ts";

/**
 * The variable with the member's own Codex home, in the environment of usine's Codex on their
 * computer. Only `keychainSignIn` reads it.
 */
export const CODEX_MEMBER_HOME = "USINE_CODEX_MEMBER_HOME";

/** Links the sign-in of the Codex home `member` into the home `directory`, in one step. */
const linkSignIn = Effect.fn("CodexRuntime.linkSignIn")(function* (
  directory: string,
  member: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const target = codexAuthFile(member);
  const current = yield* Effect.option(fs.readLink(codexAuthFile(directory)));
  if (Option.contains(current, target)) return;
  const staged = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".link-" });
  yield* fs.symlink(target, codexAuthFile(staged));
  yield* fs.rename(codexAuthFile(staged), codexAuthFile(directory));
  yield* Effect.logInfo("Linked the member's Codex sign-in into usine's own Codex home");
}, Effect.scoped);

/**
 * Makes `directory` the home of usine's Codex on a member's computer, and returns the environment
 * that selects it. In their own home, a rule that always allows a command runs it outside the
 * sandbox. This home has only their sign-in: a link to their `auth.json`, which Codex reads and
 * refreshes through the link, so that no copy of it goes out of date. The link can lead to no file
 * until the member signs in.
 */
export const codexComputerEnvironment = Effect.fn("CodexRuntime.computerEnvironment")(function* ({
  directory,
  environment,
}: ComputerDirectory) {
  yield* Effect.annotateCurrentSpan({ harness: codex.id, directory });
  const fs = yield* FileSystem.FileSystem;
  const member = codexHome({ ...environment, HOME: environment["HOME"] ?? "" });
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(linkSignIn(directory, member)),
    Effect.tapError((error) =>
      Effect.logError("Can't prepare usine's own Codex home", { directory, error: error.message }),
    ),
    Effect.mapError(() =>
      HarnessUnavailableError.make({
        harness: codex.id,
        capability: "login",
        message: "usine can't use its Codex folder on this computer. Its log has the cause.",
      }),
    ),
  );
  return { ...environment, CODEX_HOME: directory, [CODEX_MEMBER_HOME]: member };
});

/**
 * Returns what to do for a member whose Codex is signed in only in their computer's keychain. An
 * entry there belongs to one Codex home, so usine's own finds none. Returns `None` when their Codex
 * is signed out too, or doesn't answer.
 */
export const keychainSignIn = Effect.fn("CodexRuntime.keychainSignIn")(function* ({
  host,
  environment,
}: ProbeTarget) {
  const member = environment[CODEX_MEMBER_HOME];
  if (member === undefined) return Option.none<string>();
  const { exitCode } = yield* probeOutput(
    host,
    { ...environment, CODEX_HOME: member },
    codex.id,
    "login",
    "codex",
    ["login", "status"],
  );
  return exitCode === 0
    ? Option.some(
        'Codex keeps its sign-in in the keychain, where usine can\'t use it. Add cli_auth_credentials_store = "file" to the config.toml of Codex, then run codex login.',
      )
    : Option.none<string>();
});

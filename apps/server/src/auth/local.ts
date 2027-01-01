import { InstanceDirectory } from "@usine/core/instance";
import { type Brand, Effect, FileSystem, Match, Option, Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { randomSecret } from "./crypto.ts";

/**
 * The local admin token at `path` can't be used: it doesn't exist, it can't be inspected or read,
 * it isn't a regular file owned by `owner` with mode 0600, or its content isn't a token. Or
 * `usine up` couldn't write it.
 */
export class AdminTokenError extends Schema.TaggedError<
  AdminTokenError,
  Brand.Brand<"@usine/server/auth/local/AdminTokenError">
>("@usine/server/AdminTokenError")("AdminTokenError", {
  problem: Schema.Literals([
    "missing",
    "uninspectable",
    "unsafe",
    "unreadable",
    "invalid",
    "unwritable",
  ]),
  path: Schema.String,
  /** The uid of the current user, which must own the file; `null` where the platform has none. */
  owner: Schema.NullOr(Schema.Int),
}) {
  /** The token's problem, and what to check. */
  override get message(): string {
    if (this.problem === "unwritable")
      return `Could not write the local admin token: ${this.path}.`;
    const what = Match.value(this.problem).pipe(
      Match.whenOr("missing", "uninspectable", () => "Could not inspect the local admin token"),
      Match.when("unsafe", () => "Unsafe local admin token"),
      Match.when("unreadable", () => "Could not read the local admin token"),
      Match.orElse(() => "Invalid local admin token; restart usine up"),
    );
    return `${what}: ${this.path}. Expected a regular file owned by uid ${this.owner ?? "of the current user"} with mode 0600, without a symbolic link.`;
  }
}

const file = (directory: InstanceDirectory) => `${directory}/.usine/admin-token`;
const Secret = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
export const readAdminToken = Effect.fn("Authentication.readAdminToken")(function* (
  directory: InstanceDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = file(directory);
  const owner = process.getuid?.();
  const failure = (problem: AdminTokenError["problem"]) =>
    AdminTokenError.make({ problem, path, owner: owner ?? null });
  yield* Effect.annotateCurrentSpan({ path });
  const info = yield* fs
    .lstat(path)
    .pipe(
      Effect.mapError(({ reason }) =>
        failure(reason._tag === "NotFound" ? "missing" : "uninspectable"),
      ),
    );
  if (
    info.type !== "File" ||
    (info.mode & 0o7777) !== 0o600 ||
    !Option.exists(info.uid, (uid) => uid === owner)
  )
    return yield* failure("unsafe");
  const raw = yield* fs.readFileString(path).pipe(Effect.mapError(() => failure("unreadable")));
  const token = yield* Schema.decodeEffect(Secret)(raw.trim()).pipe(
    Effect.mapError(() => failure("invalid")),
  );
  return Redacted.make(token);
});
export const writeAdminToken = Effect.fn("Authentication.writeAdminToken")(function* (
  directory: InstanceDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const token = randomSecret();
  const suffix = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const temporary = `${file(directory)}.${suffix}`;
  yield* fs.writeFileString(temporary, Redacted.value(token), { mode: 0o600, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, file(directory))),
    Effect.mapError(() =>
      AdminTokenError.make({
        problem: "unwritable",
        path: file(directory),
        owner: process.getuid?.() ?? null,
      }),
    ),
  );
  yield* Effect.logInfo("Local admin token written", { directory });
  return token;
});

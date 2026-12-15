import { ApiContract } from "@usine/api/versions";
import { type Brand, Effect, FileSystem, Path, Schema } from "effect";

/** The installed API version or contract fingerprint couldn't be read. */
export class ApiVersionError extends Schema.TaggedError<
  ApiVersionError,
  Brand.Brand<"@usine/server/api-package/ApiVersionError">
>("@usine/server/ApiVersionError")("ApiVersionError", { cause: Schema.Defect() }) {}

const PackageVersionFromJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.NonEmptyString }),
);

const apiVersionError = (cause: unknown) => ApiVersionError.make({ cause });

const readApiFile = Effect.fn("Versions.readApiFile")(function* (
  file: "../package.json" | "contract.txt",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The API entry point and contract.txt are both in dist/.
  const url = yield* Effect.try({
    try: () => new URL(file, import.meta.resolve("@usine/api")),
    catch: apiVersionError,
  });
  const location = yield* path.fromFileUrl(url).pipe(Effect.mapError(apiVersionError));
  yield* Effect.annotateCurrentSpan({ location });
  return yield* fileSystem.readFileString(location).pipe(Effect.mapError(apiVersionError));
});

/** Returns the version of the API package that Node resolves from the server. */
export const installedApiVersion = Effect.fn("Versions.installedApiVersion")(function* () {
  const source = yield* readApiFile("../package.json");
  const { version } = yield* Schema.decodeEffect(PackageVersionFromJson)(source).pipe(
    Effect.mapError(apiVersionError),
  );
  yield* Effect.annotateCurrentSpan({ version });
  return version;
});

/** Reads the fingerprint generated alongside the installed OpenAPI document and catalog. */
export const installedApiContract = Effect.fn("Versions.installedApiContract")(function* () {
  const source = yield* readApiFile("contract.txt");
  const contract = yield* Schema.decodeEffect(ApiContract)(source.trim()).pipe(
    Effect.mapError(apiVersionError),
  );
  yield* Effect.annotateCurrentSpan({ contract });
  return contract;
});

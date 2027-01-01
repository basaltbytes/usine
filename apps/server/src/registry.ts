import { type Brand, Effect, Schema } from "effect";
import semver from "semver";
import { runCommand } from "./command.ts";

const NPM_VIEW_TIMEOUT = "30 seconds";

/** The registry has no version of the package that matches the spec, or npm couldn't ask it. */
export class PackageLookupError extends Schema.TaggedError<
  PackageLookupError,
  Brand.Brand<"@usine/server/registry/PackageLookupError">
>("@usine/server/PackageLookupError")("PackageLookupError", {
  packageName: Schema.String,
  spec: Schema.String,
  reason: Schema.String,
}) {}

const Versions = Schema.fromJsonString(Schema.Union([Schema.String, Schema.Array(Schema.String)]));
const Dependencies = Schema.Record(Schema.String, Schema.String);
/** npm 12 prints an array of one object for one version, and earlier releases print the object. */
const PublishedDependencies = Schema.fromJsonString(
  Schema.Union([Dependencies, Schema.Array(Dependencies)]),
);

/** Runs `npm view <name>@<spec> <fields> --json` in `directory`, so its `.npmrc` applies. */
const npmView = (directory: string, name: string, spec: string, ...fields: ReadonlyArray<string>) =>
  runCommand(
    "npm",
    ["view", `${name}@${spec}`, ...fields, "--json"],
    directory,
    NPM_VIEW_TIMEOUT,
  ).pipe(
    Effect.mapBoth({
      onSuccess: ({ stdout }) => stdout.trim(),
      onFailure: (error) =>
        PackageLookupError.make({ packageName: name, spec, reason: error.reason }),
    }),
  );

/**
 * Returns the version that `spec`, a version, range, or dist-tag, resolves to on the registry: the
 * highest one for a range.
 */
export const resolveVersion = Effect.fn("Registry.resolveVersion")(function* (
  directory: string,
  name: string,
  spec: string,
) {
  yield* Effect.annotateCurrentSpan({ name, spec });
  const output = yield* npmView(directory, name, spec, "version");
  const decoded = yield* Schema.decodeEffect(Versions)(output).pipe(
    Effect.mapError(() =>
      PackageLookupError.make({ packageName: name, spec, reason: "no published version matches" }),
    ),
  );
  const versions = Schema.is(Schema.String)(decoded) ? [decoded] : decoded;
  const version = versions.at(-1);
  if (version === undefined) {
    return yield* PackageLookupError.make({
      packageName: name,
      spec,
      reason: "no published version matches",
    });
  }
  return version;
});

/**
 * Returns the published dependencies of `name@version` in `field`, `dependencies` by default, with
 * their version specs.
 */
export const dependenciesOf = Effect.fn("Registry.dependenciesOf")(function* (
  directory: string,
  name: string,
  version: string,
  field: "dependencies" | "peerDependencies" = "dependencies",
) {
  const output = yield* npmView(directory, name, version, field);
  if (output === "") return {};
  const published = yield* Schema.decodeEffect(PublishedDependencies)(output).pipe(
    Effect.mapError((error) =>
      PackageLookupError.make({ packageName: name, spec: version, reason: error.message }),
    ),
  );
  return Schema.is(Dependencies)(published) ? published : (published[0] ?? {});
});

/** What a published version declares about the packages that it needs. */
const PublishedManifest = Schema.Struct({
  version: Schema.String,
  dependencies: Schema.optionalKey(Dependencies),
  peerDependencies: Schema.optionalKey(Dependencies),
});

/** npm prints an object for one version, or an array, which depends on the npm release. */
const PublishedManifests = Schema.fromJsonString(
  Schema.Union([PublishedManifest, Schema.Array(PublishedManifest)]),
);

/** How many versions of a package one `npm view` reads, which bounds its command line. */
export const MANIFESTS_PER_READ = 500;

/** Orders versions by preference: releases before prereleases, and newest first. */
const byPreference = (left: string, right: string): number =>
  Number(semver.prerelease(left) !== null) - Number(semver.prerelease(right) !== null) ||
  semver.rcompare(left, right);

/** Returns the published versions of `name`: releases before prereleases, each newest first. */
export const publishedVersions = Effect.fn("Registry.publishedVersions")(function* (
  directory: string,
  name: string,
) {
  yield* Effect.annotateCurrentSpan({ name });
  const output = yield* npmView(directory, name, "*", "versions");
  const versions = yield* Schema.decodeEffect(Versions)(output).pipe(
    Effect.mapError((error) =>
      PackageLookupError.make({ packageName: name, spec: "*", reason: error.message }),
    ),
  );
  return (Schema.is(Schema.String)(versions) ? [versions] : [...versions]).sort(byPreference);
});

/**
 * Returns the manifests of the published `versions` of `name`, at most {@link MANIFESTS_PER_READ},
 * in the order of {@link publishedVersions}.
 */
export const publishedManifests = Effect.fn("Registry.publishedManifests")(function* (
  directory: string,
  name: string,
  versions: ReadonlyArray<string>,
) {
  yield* Effect.annotateCurrentSpan({ name, versions: versions.length });
  const spec = versions.join(" || ");
  const fields = ["name", "version", "dependencies", "peerDependencies"];
  const output = yield* npmView(directory, name, spec, ...fields);
  const manifests = yield* Schema.decodeEffect(PublishedManifests)(output).pipe(
    Effect.mapError((error) =>
      PackageLookupError.make({ packageName: name, spec, reason: error.message }),
    ),
  );
  return (Schema.is(PublishedManifest)(manifests) ? [manifests] : [...manifests]).sort(
    (left, right) => byPreference(left.version, right.version),
  );
});

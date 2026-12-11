// Compares the OpenAPI document and the message catalog that the @usine/api build ships with those
// of the latest version on npm, and fails when they differ without the version bump that the
// difference needs in the pending changesets.
//
//   node scripts/ci/api-compatibility.mjs   after `pnpm build`
//
// It packs packages/api, so a tarball without openapi.json or messages/en.json fails it. Before
// 1.0.0, any difference needs a minor bump. The catalog rules for later are in classifyCatalog;
// from 1.0.0, a breaking difference of the document needs `oasdiff breaking`, which this script
// doesn't run yet, so any difference of the document needs a minor bump.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { parse } from "yaml";

export const PACKAGE = "@usine/api";
const DOCUMENT = "openapi.json";
const CATALOG = "messages/en.json";

/** The levels of a change and of a version bump, from none to major. */
const LEVELS = ["none", "patch", "minor", "major"];
const rank = (level) => LEVELS.indexOf(level);
const highest = (levels) =>
  levels.reduce((top, level) => (rank(level) > rank(top) ? level : top), "none");

/** A change of the catalog, by the bump that it needs from 1.0.0. */
const CHANGE_BUMP = { breaking: "major", additive: "minor", patch: "patch" };

// Annotations that a JSON Schema carries for a reader: changing them doesn't change a type.
const ANNOTATIONS = new Set(["title", "description", "examples", "$comment"]);
// Keywords whose value maps names to schemas, and keywords whose value is data, not a schema.
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "dependentSchemas"]);
const LITERALS = new Set(["enum", "const", "default", "required"]);

const isObject = (value) => value instanceof Object && !Array.isArray(value);
const byKey = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * `schema` with every `#/$defs/<name>` reference replaced by its definition, without annotations,
 * and with its keys in order, so that two schemas of the same type compare equal.
 */
const resolved = (schema, definitions, seen = new Set()) => {
  if (!isObject(schema)) return schema;
  const reference = /^#\/\$defs\/(.+)$/u.exec(String(schema.$ref ?? ""));
  if (reference !== null && !seen.has(reference[1]) && reference[1] in definitions) {
    return resolved(definitions[reference[1]], definitions, new Set([...seen, reference[1]]));
  }
  const inner = (value) => resolved(value, definitions, seen);
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !ANNOTATIONS.has(key) && key !== "$defs")
      .map(([key, value]) => {
        if (LITERALS.has(key)) return [key, value];
        if (SCHEMA_MAPS.has(key) && isObject(value))
          return [
            key,
            Object.fromEntries(
              Object.entries(value)
                .sort(byKey)
                .map(([name, item]) => [name, inner(item)]),
            ),
          ];
        if (Array.isArray(value)) return [key, value.map(inner)];
        return [key, inner(value)];
      })
      .sort(byKey),
  );
};

/** The arguments of an entry's data: each top-level key with its resolved schema, and the required ones. */
const argumentsOf = (data) => {
  const definitions = isObject(data?.$defs) ? data.$defs : {};
  const root = resolved(data ?? {}, definitions);
  const { properties = {}, required = [], ...rest } = root;
  return { properties, required: new Set(required), rest };
};

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/**
 * Classifies the differences between two catalogs (`{ locale, messages }`): removing a code,
 * removing an argument from an entry's data, or changing an argument's type is breaking; a new code
 * or a new optional argument is additive; a changed pattern or title alone is a patch. Any other
 * change of an entry's data, such as a new required argument, is breaking.
 * Returns `[{ code, change, reason }]`, where `change` is `breaking`, `additive`, or `patch`.
 */
export const classifyCatalog = (published, generated) => {
  const before = published.messages ?? {};
  const after = generated.messages ?? {};
  const changes = [];
  const add = (code, change, reason) => changes.push({ code, change, reason });
  for (const code of Object.keys(before).sort()) {
    if (!(code in after)) {
      add(code, "breaking", "the code is removed");
      continue;
    }
    const old = argumentsOf(before[code].data);
    const now = argumentsOf(after[code].data);
    for (const name of Object.keys(old.properties)) {
      if (!(name in now.properties)) add(code, "breaking", `the argument ${name} is removed`);
      else if (!same(old.properties[name], now.properties[name]))
        add(code, "breaking", `the type of the argument ${name} changes`);
      else if (old.required.has(name) !== now.required.has(name))
        add(
          code,
          "breaking",
          `the argument ${name} becomes ${now.required.has(name) ? "required" : "optional"}`,
        );
    }
    for (const name of Object.keys(now.properties)) {
      if (name in old.properties) continue;
      if (now.required.has(name)) add(code, "breaking", `the required argument ${name} is added`);
      else add(code, "additive", `the optional argument ${name} is added`);
    }
    if (!same(old.rest, now.rest)) add(code, "breaking", "the schema of its data changes");
    if (before[code].message !== after[code].message) add(code, "patch", "its pattern changes");
    if (before[code].title !== after[code].title) add(code, "patch", "its title changes");
  }
  for (const code of Object.keys(after).sort()) {
    if (!(code in before)) add(code, "additive", "the code is added");
  }
  return changes;
};

/**
 * Returns the JSON pointers at which two documents differ, ignoring `info.version`, which is the
 * package's version in each.
 */
export const documentDifferences = (published, generated) => {
  const differences = [];
  const walk = (left, right, pointer) => {
    if (pointer === "/info/version") return;
    if (isObject(left) && isObject(right)) {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
      for (const key of keys) {
        const child = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        if (!(key in right)) differences.push(`${child} is removed`);
        else if (!(key in left)) differences.push(`${child} is added`);
        else walk(left[key], right[key], child);
      }
    } else if (!same(left, right)) {
      differences.push(`${pointer || "/"} changes`);
    }
  };
  walk(published, generated, "");
  return differences;
};

/**
 * The bump of `@usine/api` that a difference needs from `publishedVersion`: before 1.0.0, a minor
 * bump for any difference; from 1.0.0, the bump of the catalog's highest change, and at least a
 * minor bump for a difference of the document.
 */
export const requiredBump = (publishedVersion, { documentChanged, catalogChanges }) => {
  if (!documentChanged && catalogChanges.length === 0) return "none";
  if (versionParts(publishedVersion)[0] === 0) return "minor";
  return highest([
    documentChanged ? "minor" : "none",
    ...catalogChanges.map(({ change }) => CHANGE_BUMP[change]),
  ]);
};

/** The major, minor, and patch numbers of `version`, without a prerelease. */
const versionParts = (version) => {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(version);
  if (match === null) throw new Error(`${version} isn't a semantic version`);
  return match.slice(1, 4).map(Number);
};

/** The bump from `from` to `to`, such as `minor` from 0.1.0 to 0.2.0, or `none`. */
export const versionBump = (from, to) => {
  const [before, after] = [versionParts(from), versionParts(to)];
  const index = after.findIndex((part, position) => part !== before[position]);
  if (index === -1 || after[index] < before[index]) return "none";
  return ["major", "minor", "patch"][index];
};

/**
 * The highest bump of `name` that the changesets `files` (`[{ name, content }]`) carry. A changeset
 * is a Markdown file whose YAML front matter maps package names to `patch`, `minor`, or `major`.
 */
export const pendingBump = (files, name = PACKAGE) =>
  highest(
    files.flatMap(({ content }) => {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
      const bumps = front === null ? null : parse(front[1]);
      const bump = isObject(bumps) ? bumps[name] : undefined;
      return LEVELS.includes(bump) ? [bump] : [];
    }),
  );

/** Reads the pending changesets of `directory`: every Markdown file but its README. */
export const readChangesets = (directory) =>
  readdirSync(directory)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => ({ name: file, content: readFileSync(join(directory, file), "utf8") }));

/**
 * Reads the version, the document, and the catalog of an npm tarball of the package. A file that
 * the tarball doesn't hold is `null`.
 */
export const readTarball = (tarball) => {
  const scratch = mkdtempSync(join(tmpdir(), "api-compatibility-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", scratch, "--no-same-owner"]);
    const read = (path) => {
      try {
        return JSON.parse(readFileSync(join(scratch, "package", path), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    };
    return {
      version: read("package.json")?.version,
      document: read(DOCUMENT),
      catalog: read(CATALOG),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** Packs the package at `directory`, as `pnpm publish` would, and reads the tarball. */
export const packed = (directory) => {
  const destination = mkdtempSync(join(tmpdir(), "api-pack-"));
  try {
    execFileSync("pnpm", ["pack", "--pack-destination", destination], {
      cwd: directory,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const [tarball] = readdirSync(destination).filter((file) => file.endsWith(".tgz"));
    if (tarball === undefined) throw new Error(`pnpm pack wrote no tarball for ${directory}`);
    return readTarball(join(destination, tarball));
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
};

/** What this check reads of a package's metadata on the registry. */
const Packument = Schema.Struct({
  "dist-tags": Schema.Struct({ latest: Schema.String }),
  versions: Schema.Record(
    Schema.String,
    Schema.Struct({
      dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.optional(Schema.String) }),
    }),
  ),
});

/** The registry couldn't be read after every attempt. */
export class RegistryUnreachable extends Error {}

/**
 * The registry answered HTTP 404 for the package's metadata. npm has `@usine/api`, so the registry
 * or its mirror is at fault.
 */
export class PackageNotFound extends Error {}

/**
 * Fetches `url`, and tries again after each delay of `delays` (ms) when the request fails or the
 * registry answers 5xx or 429. Throws `RegistryUnreachable` after the last attempt.
 */
const fetchWithRetries = async (url, { fetch, delays }) => {
  let failure;
  for (const delay of [...delays, null]) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (response.status < 500 && response.status !== 429) return response;
      failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = error?.cause?.code ?? error?.message ?? String(error);
    }
    if (delay !== null) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new RegistryUnreachable(`${url}: ${failure}`);
};

/**
 * Reads the latest published version of `name` from `registry`:
 * `{ status: "published", version, document, catalog }`, where a file that the tarball doesn't
 * hold is `null`. Throws `RegistryUnreachable` when the registry can't be read, `PackageNotFound`
 * when it has no such package, and an error when its answer is unexpected or the tarball's
 * integrity doesn't match.
 */
export const fetchPublished = async (
  name,
  { registry, fetch = globalThis.fetch, delays = [2_000, 10_000] },
) => {
  const url = new URL(encodeURIComponent(name), registry);
  const packument = await fetchWithRetries(url, { fetch, delays });
  if (packument.status === 404) throw new PackageNotFound(`${url}: HTTP 404`);
  if (!packument.ok) throw new Error(`The registry answered HTTP ${packument.status} for ${name}`);
  const metadata = Schema.decodeUnknownSync(Packument)(await packument.json());
  const version = metadata["dist-tags"].latest;
  const dist = metadata.versions[version]?.dist;
  if (dist === undefined)
    throw new Error(`The registry's metadata for ${name} has no version ${version}`);
  const download = await fetchWithRetries(dist.tarball, { fetch, delays });
  if (!download.ok)
    throw new Error(`The registry answered HTTP ${download.status} for ${dist.tarball}`);
  const bytes = Buffer.from(await download.arrayBuffer());
  if (dist.integrity?.startsWith("sha512-")) {
    const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (digest !== dist.integrity)
      throw new Error(`The tarball of ${name}@${version} doesn't match its integrity`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "api-published-"));
  try {
    const tarball = join(scratch, "published.tgz");
    writeFileSync(tarball, bytes);
    return { status: "published", ...readTarball(tarball), version };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const MAX_LISTED = 20;

const listed = (lines) =>
  lines.length > MAX_LISTED
    ? [...lines.slice(0, MAX_LISTED), `… and ${lines.length - MAX_LISTED} more`]
    : lines;

/**
 * Decides the check from what the build packed (`generated`), what npm has (`published`), the
 * version of the package in this tree (`localVersion`), and the pending `changesets`. Returns
 * `{ outcome, lines }`, where `outcome` is `pass`, `warn`, or `fail`, and the last line is the verdict.
 *
 * - A packed tarball without the document or the catalog fails: npm would get it without them.
 * - A package whose latest tarball holds neither file passes with a warning: there is nothing to
 *   compare with until a version that ships them is published.
 * - Otherwise each difference needs its bump, from a pending changeset of `@usine/api` or from the
 *   version in this tree, which `changeset version` raised in a release pull request.
 */
export const evaluate = ({ generated, published, localVersion, changesets }) => {
  const missing = [
    generated.document === null ? DOCUMENT : null,
    generated.catalog === null ? CATALOG : null,
  ].filter((file) => file !== null);
  if (missing.length > 0)
    return {
      outcome: "fail",
      lines: [
        `The packed ${PACKAGE} has no ${missing.join(" and no ")}. Build it with pnpm build, and check the files list of packages/api/package.json.`,
      ],
    };
  const absent = [
    published.document === null ? DOCUMENT : null,
    published.catalog === null ? CATALOG : null,
  ].filter((file) => file !== null);
  if (absent.length === 2)
    return {
      outcome: "warn",
      lines: [
        `${PACKAGE}@${published.version}, the latest on npm, ships no ${DOCUMENT} and no ${CATALOG}, so there is nothing to compare the contract with. The first version that ships them is the baseline of this check.`,
      ],
    };
  const documentChanges =
    published.document === null ? [] : documentDifferences(published.document, generated.document);
  const catalogChanges =
    published.catalog === null ? [] : classifyCatalog(published.catalog, generated.catalog);
  const required = requiredBump(published.version, {
    documentChanged: documentChanges.length > 0,
    catalogChanges,
  });
  const pending = pendingBump(changesets);
  const raised = versionBump(published.version, localVersion);
  const bump = highest([pending, raised]);
  const lines = [
    ...absent.map(
      (file) =>
        `${PACKAGE}@${published.version} ships no ${file}, so this check compares only the other file.`,
    ),
    `Compared with ${PACKAGE}@${published.version} on npm: ${documentChanges.length} differences in ${DOCUMENT}, ${catalogChanges.length} in ${CATALOG}.`,
    ...listed(documentChanges).map((line) => `  ${DOCUMENT}: ${line}`),
    ...listed(
      catalogChanges.map(({ code, change, reason }) => `${code}: ${reason} (${change})`),
    ).map((line) => `  ${CATALOG}: ${line}`),
  ];
  if (rank(bump) >= rank(required))
    return {
      outcome: absent.length > 0 ? "warn" : "pass",
      lines: [
        ...lines,
        required === "none"
          ? `The contract is the one of ${PACKAGE}@${published.version}.`
          : `The changes need a ${required} bump of ${PACKAGE}, and the pending changesets or the version in this tree (${localVersion}) carry a ${bump} bump.`,
      ],
    };
  return {
    outcome: "fail",
    lines: [
      ...lines,
      `The changes need a ${required} bump of ${PACKAGE}, and the pending changesets carry ${bump === "none" ? "none" : `only a ${bump} bump`}. Add a changeset, .changeset/<slug>.md, whose front matter is "${PACKAGE}": ${required}, and describe the change of the contract in its paragraph.`,
    ],
  };
};

/**
 * Runs the check on the package in `root`, against `registry`, prints its lines, and returns the
 * exit status: 1 when the check fails or the registry can't be read or has no `@usine/api`, and 0
 * otherwise. `pack`, `fetch`, and `delays` replace the packing and the requests in tests.
 */
export const main = async ({
  root = fileURLToPath(new URL("../../", import.meta.url)),
  registry = process.env.npm_config_registry ?? "https://registry.npmjs.org/",
  pack = packed,
  fetch,
  delays,
} = {}) => {
  const generated = pack(join(root, "packages/api"));
  let published;
  try {
    published = await fetchPublished(PACKAGE, { registry, fetch, delays });
  } catch (error) {
    // A pass would let a contract change merge without its bump, unseen; a run again costs little.
    if (error instanceof RegistryUnreachable) {
      console.error(
        `::error::The registry ${registry} is unreachable, so the contract can't be compared with the published one (${error.message}). Run the job again.`,
      );
      return 1;
    }
    if (error instanceof PackageNotFound) {
      console.error(
        `::error::The registry ${registry} has no ${PACKAGE}, which npm publishes, so the registry or its mirror is at fault and the contract can't be compared with the published one (${error.message}). Check npm_config_registry, or run the job again.`,
      );
      return 1;
    }
    throw error;
  }
  const { outcome, lines } = evaluate({
    generated,
    published,
    localVersion: generated.version,
    changesets: readChangesets(join(root, ".changeset")),
  });
  const annotation = { pass: "", warn: "::warning::", fail: "::error::" }[outcome];
  for (const line of lines.slice(0, -1)) console.log(line);
  (outcome === "fail" ? console.error : console.log)(`${annotation}${lines.at(-1)}`);
  return outcome === "fail" ? 1 : 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();

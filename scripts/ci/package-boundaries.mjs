// Checks that the package manifests keep usine's public surface: the contract packages install no
// server package, a client names only the packages that a client may import, a plugin names only
// the packages that a plugin may import, and @usine/api keeps a version of its own.
//
// `.oxlintrc.json` enforces the same boundary on each source file; this check catches a
// dependency that would make an installed contract pull in a server package. The lint rule allows
// `@usine/github` in every plugin, because it can't read a manifest; this check ties a plugin's
// `@usine/github` dependency to the `github` entry of its manifest's `uses`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The packages whose only dependencies are `@usine/core` and `effect`. */
const CONTRACTS = ["packages/api", "packages/plugin"];
const CONTRACT_DEPENDENCIES = new Set(["@usine/core", "effect"]);

/** The client packages and the `@usine/*` packages that a client may name. */
const CLIENTS = ["apps/web", "apps/desktop"];
const CLIENT_PACKAGES = new Set(["@usine/core", "@usine/api"]);

/**
 * The internal packages that a client still names until #1632 moves the rules that use them to
 * the server. Each entry must be a dependency that the client has; empty this list as #1632 lands.
 */
export const CLIENT_EXCEPTIONS = {
  "apps/web": ["@usine/agents", "@usine/config", "@usine/github", "@usine/orchestrator"],
};

/** The plugin packages and the `@usine/*` packages that a plugin may name. */
const PLUGIN = /^packages\/plugin-[^/]+$/u;
const PLUGIN_PACKAGES = new Set(["@usine/core", "@usine/plugin"]);
/** The package of each host service, which a plugin names when it declares that service. */
export const HOST_SERVICE_PACKAGES = { github: "@usine/github" };

const RUNTIME_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];
const ALL_FIELDS = [...RUNTIME_FIELDS, "devDependencies"];

const names = (manifest, fields) =>
  [...new Set(fields.flatMap((field) => Object.keys(manifest[field] ?? {})))].sort();

/**
 * Returns a description of each boundary that `packages` break, or an empty array.
 *
 * `packages` lists each workspace package as its repository-relative `path` and its parsed
 * `manifest`. `changesets` is the parsed `.changeset/config.json`. `clientExceptions` maps a
 * client path to the internal packages that it may still name. `pluginUses` maps each plugin
 * package's path to the `uses` list of its plugin's manifest, as `pluginManifestUses` reads it.
 */
export const boundaryProblems = ({
  packages,
  changesets,
  clientExceptions = CLIENT_EXCEPTIONS,
  pluginUses = {},
}) => {
  const problems = [];
  const tooling = new Set(
    packages.filter(({ path }) => path.startsWith("tooling/")).map(({ manifest }) => manifest.name),
  );
  for (const { path, manifest } of packages) {
    if (CONTRACTS.includes(path)) {
      for (const name of names(manifest, RUNTIME_FIELDS)) {
        if (!CONTRACT_DEPENDENCIES.has(name))
          problems.push(`${path} depends on ${name}; it may depend only on @usine/core and effect`);
      }
    }
    if (CLIENTS.includes(path)) {
      const excepted = new Set(clientExceptions[path] ?? []);
      for (const name of names(manifest, ALL_FIELDS)) {
        if (!name.startsWith("@usine/") || CLIENT_PACKAGES.has(name) || tooling.has(name)) continue;
        if (!excepted.has(name))
          problems.push(`${path} names ${name}; a client names only @usine/core and @usine/api`);
      }
      for (const name of excepted) {
        if (!names(manifest, ALL_FIELDS).includes(name))
          problems.push(`${path} no longer names ${name}; remove it from CLIENT_EXCEPTIONS`);
      }
    }
    if (PLUGIN.test(path)) {
      const hostServices = new Set(Object.values(HOST_SERVICE_PACKAGES));
      for (const name of names(manifest, ALL_FIELDS)) {
        if (!name.startsWith("@usine/") || PLUGIN_PACKAGES.has(name) || tooling.has(name)) continue;
        if (!hostServices.has(name))
          problems.push(
            `${path} names ${name}; a plugin names only @usine/core, @usine/plugin, and the package of each host service it declares`,
          );
      }
      const uses = pluginUses[path];
      if (uses === undefined) {
        problems.push(
          `${path} has no plugin manifest; its root entry exports its plugin as default`,
        );
        continue;
      }
      const dependencies = names(manifest, RUNTIME_FIELDS);
      for (const [service, name] of Object.entries(HOST_SERVICE_PACKAGES)) {
        const declared = uses.includes(service);
        if (dependencies.includes(name) && !declared)
          problems.push(
            `${path} depends on ${name}, but its manifest doesn't list ${service} in uses`,
          );
        if (declared && !dependencies.includes(name))
          problems.push(`${path} lists ${service} in uses, but doesn't depend on ${name}`);
      }
    }
  }
  for (const kind of ["fixed", "linked"]) {
    for (const group of changesets[kind] ?? []) {
      if (group.includes("@usine/api"))
        problems.push(
          `.changeset/config.json puts @usine/api in a ${kind} group; its version is the API's own`,
        );
    }
  }
  return problems;
};

/** Reads the workspace packages under `repository`'s `apps`, `packages`, and `tooling` folders. */
export const workspacePackages = (repository) =>
  ["apps", "packages", "tooling"].flatMap((folder) =>
    readdirSync(join(repository, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${folder}/${entry.name}`)
      .filter((path) => existsSync(join(repository, path, "package.json")))
      .map((path) => ({
        path,
        manifest: JSON.parse(readFileSync(join(repository, path, "package.json"), "utf8")),
      })),
  );

/**
 * Reads the `uses` list of each plugin package's manifest, by the path of the package. A plugin
 * package's root entry exports its plugin as default; the manifest is that plugin encoded with
 * `manifestJson`, from the package's build. A package without a build or a default export has no
 * entry, which `boundaryProblems` reports.
 */
export const pluginManifestUses = async (repository, packages) => {
  const entries = await Promise.all(
    packages
      .filter(({ path }) => PLUGIN.test(path))
      .map(async ({ path, manifest }) => {
        const require = createRequire(join(repository, path, "package.json"));
        const entry = manifest.exports?.["."]?.default;
        if (entry === undefined || !existsSync(join(repository, path, entry))) return [];
        const { default: plugin } = await import(pathToFileURL(join(repository, path, entry)).href);
        if (plugin === undefined) return [];
        const { Effect } = await import(pathToFileURL(require.resolve("effect")).href);
        const { manifestJson } = await import(
          pathToFileURL(require.resolve("@usine/plugin/manifest")).href
        );
        const { uses } = await Effect.runPromise(manifestJson(plugin));
        return [[path, uses]];
      }),
  );
  return Object.fromEntries(entries.flat());
};

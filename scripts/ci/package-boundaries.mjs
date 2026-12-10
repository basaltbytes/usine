// Checks that the package manifests keep usine's public surface: the contract packages install no
// server package, a client names only the packages that a client may import, a plugin names only
// the packages that a plugin may import, and @usine/api keeps a version of its own.
//
// `.oxlintrc.json` enforces the same boundary on each source file; this check catches a
// dependency that would make an installed contract pull in a server package.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
  "apps/web": [
    "@usine/agents",
    "@usine/config",
    "@usine/engine",
    "@usine/gateway",
    "@usine/github",
    "@usine/orchestrator",
  ],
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
 * client path to the internal packages that it may still name.
 */
export const boundaryProblems = ({
  packages,
  changesets,
  clientExceptions = CLIENT_EXCEPTIONS,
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

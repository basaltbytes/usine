// Builds and packs the published workspace packages, and reads what npm installed from them.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "yaml";

export const repository = resolve(import.meta.dirname, "..");

export const run = (command, args, cwd, env = process.env) =>
  execFileSync(command, args, { cwd, env, stdio: "inherit" });

/** The published workspace packages, each with its `name`, `version`, and `path`. */
export const publishedPackages = () =>
  JSON.parse(
    execFileSync("pnpm", ["list", "--recursive", "--depth", "-1", "--json"], {
      cwd: repository,
      encoding: "utf8",
    }),
  ).filter((member) => member.private === false);

/**
 * Returns the members of `published` that `roots` name, with the published packages that they
 * depend on at run time, transitively.
 */
export const dependencyClosure = (published, roots) => {
  const byName = new Map(published.map((member) => [member.name, member]));
  const closure = new Map();
  const visit = (name) => {
    const member = byName.get(name);
    if (member === undefined || closure.has(name)) return;
    closure.set(name, member);
    const manifest = JSON.parse(readFileSync(join(member.path, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) visit(dependency);
  };
  for (const root of roots) {
    if (!byName.has(root)) throw new Error(`${root} isn't a published workspace package`);
    visit(root);
  }
  return [...closure.values()];
};

/**
 * Builds `members` and packs each into `destination` with pnpm, which writes the versions of
 * their `workspace:` and `catalog:` references. Returns the path of each tarball, by name.
 */
export const packPackages = (members, destination) => {
  run(
    "pnpm",
    ["turbo", "run", "build", ...members.map(({ name }) => `--filter=${name}`)],
    repository,
  );
  const tarballs = new Map();
  for (const { name, version, path } of members) {
    run("pnpm", ["pack", "--pack-destination", destination], path);
    const tarball = join(
      destination,
      `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`,
    );
    if (!existsSync(tarball)) throw new Error(`pnpm pack wrote no ${tarball}`);
    tarballs.set(name, tarball);
  }
  return tarballs;
};

/** Returns the folders of the packages under `modules`, a `node_modules` folder, at any depth. */
export const installedFolders = (modules) =>
  readdirSync(modules)
    .filter((entry) => !entry.startsWith("."))
    .flatMap((entry) =>
      entry.startsWith("@")
        ? readdirSync(join(modules, entry)).map((name) => join(modules, entry, name))
        : [join(modules, entry)],
    )
    .flatMap((folder) => {
      const nested = join(folder, "node_modules");
      return [folder, ...(existsSync(nested) ? installedFolders(nested) : [])];
    });

/**
 * Throws when a package that npm installed in `project` has a version that pnpm-lock.yaml doesn't
 * resolve. Skips the packages in `packed`, the names of those installed from local tarballs.
 */
export const assertLockedVersions = (project, packed) => {
  const { packages } = parse(readFileSync(join(repository, "pnpm-lock.yaml"), "utf8"));
  const local = new Set(packed);
  const external = installedFolders(join(project, "node_modules"))
    .map((folder) => {
      const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
      return { name, id: `${name}@${version}`, path: relative(project, folder) };
    })
    .filter(({ name }) => !local.has(name));
  const unlocked = external.filter(({ id }) => !Object.hasOwn(packages, id));
  if (unlocked.length > 0) {
    const lines = unlocked.map(({ id, path }) => `  ${id} at ${path}`);
    throw new Error(
      `${project} has ${unlocked.length} packages that pnpm-lock.yaml doesn't resolve:\n${lines.join("\n")}`,
    );
  }
  console.log(`ok      ${external.length} external packages in ${project} match pnpm-lock.yaml`);
};

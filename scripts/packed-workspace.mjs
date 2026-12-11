// Builds and packs the published workspace packages for the packed-install checks.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

// Packs every published workspace package, installs the tarballs with npm into an empty project,
// with the versions that pnpm-lock.yaml resolves for their dependencies, and imports each entry
// point. Fails when an installed @earendil-works package is not at a version of the lockfile.
// Usage: node scripts/check-packed-install.mjs [scratch-directory]
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { startLockfileRegistry } from "./lockfile-registry/registry.mjs";
import { packPackages, publishedPackages, repository, run } from "./packed-workspace.mjs";
import { assertPackageRepository } from "./release/next.mjs";

const scratch = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "usine-packed-install-")));
const tarballs = join(scratch, "tarballs");
const project = join(scratch, "project");

const passes = (command, args) =>
  spawnSync(command, args, { cwd: project, stdio: "inherit" }).status === 0;

rmSync(tarballs, { force: true, recursive: true });
rmSync(project, { force: true, recursive: true });
mkdirSync(tarballs, { recursive: true });
mkdirSync(project, { recursive: true });
console.log(`Scratch directory: ${scratch}`);

const published = publishedPackages();
const packed = [...packPackages(published, tarballs).values()];

writeFileSync(
  join(project, "package.json"),
  JSON.stringify({ name: "usine-packed-install", private: true, type: "module" }),
);
const registry = await startLockfileRegistry({ members: published });
run("npm", ["install", "--no-audit", "--no-fund", ...packed], project, registry.environment);
await registry.close();

for (const { name, path } of published) {
  const file = join(project, "node_modules", name, "package.json");
  assertPackageRepository(JSON.parse(readFileSync(file, "utf8")), relative(repository, path));
}

const scope = join(project, "node_modules", "@usine");
const specifiers = readdirSync(scope).flatMap((name) => {
  const manifest = JSON.parse(readFileSync(join(scope, name, "package.json"), "utf8"));
  return Object.keys(manifest.exports ?? {}).map((subpath) => `@usine/${name}${subpath.slice(1)}`);
});
// @usine/server has no exports map; the `usine` CLI imports these command modules lazily.
specifiers.push(
  "@usine/server/dist/up.js",
  "@usine/server/dist/backup.js",
  "@usine/server/dist/export-run.js",
);

const importAll = `
let failed = 0;
for (const specifier of ${JSON.stringify(specifiers)}) {
  try {
    // A JSON export, such as @usine/api/openapi.json, is a build output that the tarball ships.
    await import(specifier, specifier.endsWith(".json") ? { with: { type: "json" } } : undefined);
    console.log("ok      " + specifier);
  } catch (error) {
    failed += 1;
    console.error("FAILED  " + specifier + "\\n        " + String(error).split("\\n")[0]);
  }
}
process.exitCode = failed === 0 ? 0 : 1;
`;

const imported = passes("node", ["--input-type=module", "--eval", importAll]);
const started = passes(join(project, "node_modules", ".bin", "usine"), ["--version"]);

const scaffoldStarted = passes(join(project, "node_modules", ".bin", "create-usine"), ["--help"]);
const scaffoldRelease = JSON.parse(
  readFileSync(join(project, "node_modules", "create-usine", "dist", "release.json"), "utf8"),
);
const serverRelease = JSON.parse(
  readFileSync(join(project, "node_modules", "@usine", "server", "package.json"), "utf8"),
);
const webRelease = JSON.parse(readFileSync(join(scope, "web", "package.json"), "utf8"));
if (
  webRelease.version !== serverRelease.version ||
  serverRelease.dependencies["@usine/web"] !== serverRelease.version ||
  serverRelease.optionalDependencies?.["@usine/web"] !== undefined ||
  webRelease.dependencies !== undefined
) {
  throw new Error("The server must pin the dependency-free web package at its own version.");
}
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
probe.close();
await once(probe, "close");
const cli = join(project, "node_modules", ".bin", "usine");
run(cli, ["up", "--allow-volatile-instance", "--detach", "--port", String(port)], project);
try {
  const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10000) });
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("text/html") ||
    !(await response.text()).includes('id="root"')
  ) {
    throw new Error("The installed server did not serve the web application.");
  }
} finally {
  run(cli, ["stop"], project);
}
const scaffoldPinned = scaffoldRelease.serverVersion === serverRelease.version;
if (!scaffoldPinned) console.error("The scaffold does not pin the packed server version.");
const essentialTemplateFiles = [
  "usine.yaml",
  "agents/developer.md",
  "projects/main/loops/implement-issue.md",
];
const scaffoldTemplates = essentialTemplateFiles.every((file) =>
  existsSync(join(project, "node_modules", "create-usine", "dist", "templates", "essential", file)),
);
if (!scaffoldTemplates) {
  console.error("The packed create-usine package is missing dist/templates/essential files.");
}

const lockfile = readFileSync(join(repository, "pnpm-lock.yaml"), "utf8");
const lockedPackages = lockfile.slice(
  lockfile.indexOf("\npackages:\n"),
  lockfile.indexOf("\nsnapshots:\n"),
);
const locked = new Map();
for (const [, name, version] of lockedPackages.matchAll(
  /^ {2}'(@earendil-works\/[^@']+)@([^'(]+)':$/gm,
)) {
  locked.set(name, [...(locked.get(name) ?? []), version]);
}

const installed = [];
const collect = (modules) => {
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const names = entry.name.startsWith("@")
      ? readdirSync(join(modules, entry.name)).map((name) => `${entry.name}/${name}`)
      : [entry.name];
    for (const name of names) {
      const directory = join(modules, name);
      if (name.startsWith("@earendil-works/")) {
        const { version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        installed.push({ name, version, path: relative(project, directory) });
      }
      if (existsSync(join(directory, "node_modules"))) collect(join(directory, "node_modules"));
    }
  }
};
collect(join(project, "node_modules"));

const drift = locked.size === 0 ? ["pnpm-lock.yaml resolves no @earendil-works package."] : [];
for (const name of new Set(installed.map((copy) => copy.name))) {
  const copies = installed.filter((copy) => copy.name === name);
  const expected = locked.get(name);
  for (const { version, path } of copies) {
    if (expected === undefined) {
      drift.push(
        `${name} ${version} is installed at ${path}, but pnpm-lock.yaml does not resolve it.`,
      );
    } else if (!expected.includes(version)) {
      drift.push(
        `${name} ${version} is installed at ${path}, but pnpm-lock.yaml resolves ${expected.join(" or ")}.`,
      );
    }
  }
  const versions = [...new Set(copies.map((copy) => copy.version))];
  if (versions.length > 1) {
    drift.push(`${name} is installed more than once, at ${versions.join(" and ")}.`);
  }
}
for (const line of drift) console.error(`DRIFT   ${line}`);
if (drift.length === 0) {
  console.log(`ok      ${installed.length} @earendil-works packages match pnpm-lock.yaml`);
}

if (
  !imported ||
  !started ||
  !scaffoldStarted ||
  !scaffoldPinned ||
  !scaffoldTemplates ||
  drift.length > 0
) {
  console.error("An npm install of the packed packages is broken.");
  process.exit(1);
}
console.log(
  "Every entry point loads from an npm install of the packed packages, and its @earendil-works packages match pnpm-lock.yaml.",
);

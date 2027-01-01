// A local npm registry that has only the versions that pnpm-lock.yaml resolves, so that npm installs
// the packed workspace packages with the dependencies that the tests ran against.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { parse } from "yaml";
import { repository } from "../packed-workspace.mjs";

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];

/** Splits a snapshot key, such as `@scope/name@1.0.0(peer@2.0.0)`, into its name and version. */
const parseKey = (key) => {
  const [id] = key.split("(");
  const at = id.indexOf("@", 1);
  return { id, name: id.slice(0, at), version: id.slice(at + 1) };
};

/**
 * Returns the registry document of every external package that the workspace folders in
 * `importers` install in production, transitively, and that `tools`, names of development
 * dependencies of the workspace root, install. In each document, the versions of the dependencies
 * are the ones that `lockfile` resolves, in place of the ranges that the package declares.
 *
 * The lockfile has no `bin` entries or install scripts, so they come from the manifests that
 * `pnpm install` wrote under `root`. Throws when a link that leads to one of these manifests is
 * missing or opens another package or version than the lockfile resolves.
 */
const lockedDocuments = ({ lockfile, root, importers, tools = [] }) => {
  const documents = new Map();
  const visited = new Set();

  const resolveKey = (alias, reference) =>
    Object.hasOwn(lockfile.snapshots, reference) ? reference : `${alias}@${reference}`;

  const readInstalled = (folder, { id, name, version }, optional) => {
    if (!existsSync(folder)) {
      // pnpm doesn't install the optional packages of other platforms.
      if (optional) return undefined;
      throw new Error(`${id} isn't installed at ${folder}. Run pnpm install --frozen-lockfile.`);
    }
    const path = realpathSync(folder);
    const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error(
        `pnpm-lock.yaml resolves ${id}, but ${folder} has ${manifest.name}@${manifest.version}. Run pnpm install --frozen-lockfile.`,
      );
    }
    return { path, manifest };
  };

  const visit = (key, folder, optional) => {
    const locked = parseKey(key);
    const installed = readInstalled(folder, locked, optional);
    if (visited.has(key)) return;
    visited.add(key);
    const { id, name, version } = locked;
    const { resolution, hasBin: _, peerDependencies: peers = {}, ...entry } = lockfile.packages[id];
    const snapshot = lockfile.snapshots[key];

    const document = documents.get(name) ?? {
      name,
      "dist-tags": { latest: version },
      versions: {},
    };
    documents.set(name, document);
    const served = (document.versions[version] ??= {
      ...entry,
      name,
      version,
      dependencies: {},
      optionalDependencies: {},
      peerDependencies: {},
      bin: installed?.manifest.bin,
      hasInstallScript: INSTALL_SCRIPTS.some((script) => installed?.manifest.scripts?.[script]),
      dist: {
        integrity: resolution.integrity,
        tarball:
          resolution.tarball ??
          `https://registry.npmjs.org/${name}/-/${posix.basename(name)}-${version}.tgz`,
      },
    });

    // pnpm links the dependencies of a package next to it.
    const modules = installed && join(installed.path, ...name.split("/").map(() => ".."));
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [alias, reference] of Object.entries(snapshot[field] ?? {})) {
        const childKey = resolveKey(alias, reference);
        const child = parseKey(childKey);
        const spec = child.name === alias ? child.version : `npm:${child.id}`;
        // A snapshot lists the peers that pnpm resolved among the dependencies. The document leaves
        // out the others, which are optional.
        const target = served[Object.hasOwn(peers, alias) ? "peerDependencies" : field];
        if ((target[alias] ??= spec) !== spec) {
          throw new Error(
            `pnpm-lock.yaml resolves ${alias} of ${id} to both ${target[alias]} and ${spec}, and an npm registry has one manifest for each version.`,
          );
        }
        visit(
          childKey,
          modules ? join(modules, alias) : "",
          modules === undefined || field === "optionalDependencies",
        );
      }
    }
  };

  const direct = [];
  const collected = new Set();
  const collect = (importer) => {
    if (collected.has(importer)) return;
    collected.add(importer);
    const entry = lockfile.importers[importer];
    if (entry === undefined) throw new Error(`pnpm-lock.yaml has no importer ${importer}`);
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [alias, { version }] of Object.entries(entry[field] ?? {})) {
        if (version.startsWith("link:")) {
          collect(posix.join(importer, version.slice("link:".length)));
        } else {
          direct.push({ importer, alias, version, optional: field === "optionalDependencies" });
        }
      }
    }
  };
  for (const importer of importers) collect(importer);
  for (const alias of tools) {
    const version = lockfile.importers["."].devDependencies[alias]?.version;
    if (version === undefined) throw new Error(`The workspace root doesn't depend on ${alias}`);
    direct.push({ importer: ".", alias, version, optional: false });
  }

  for (const { importer, alias, version, optional } of direct) {
    visit(resolveKey(alias, version), join(root, importer, "node_modules", alias), optional);
  }
  // Only the workspace packages declare ranges here. npm prefers `latest` in a range, so it starts
  // from the version that pnpm resolved for them. It can still replace that version with a later one
  // that another package depends on and the range accepts.
  for (const { alias, version } of direct.toReversed()) {
    const locked = parseKey(resolveKey(alias, version));
    documents.get(locked.name)["dist-tags"].latest = locked.version;
  }
  return documents;
};

/** Returns the registry's record of a package version from its packed `tarball`. */
const packedVersion = (tarball) => {
  const manifest = JSON.parse(
    execFileSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }),
  );
  const digest = createHash("sha512").update(readFileSync(tarball)).digest("base64");
  return {
    tarball,
    manifest: {
      ...manifest,
      hasInstallScript: INSTALL_SCRIPTS.some((script) => manifest.scripts?.[script]),
      dist: { integrity: `sha512-${digest}` },
    },
  };
};

/**
 * Starts a registry for npm installs of the packed `members` of the workspace, and of `tools`,
 * names of development dependencies of the workspace root. It answers "not found" for a workspace
 * package and for any version that pnpm-lock.yaml doesn't have. npm downloads the tarballs from
 * registry.npmjs.org, at the exact version, and checks them against the lockfile's integrity.
 * `root` is the folder of the workspace.
 *
 * Returns the `environment` that npm must run in, without the settings that pnpm passes to the
 * scripts it starts and without the user's and the host's npm configuration, `publish`, which adds
 * the package version of a packed tarball and tags it `latest`, and `close`. `publish` can add
 * several versions of one tarball: `changes` has the fields that each one's record replaces.
 */
export const startLockfileRegistry = async ({ members, tools, root = repository }) => {
  const documents = lockedDocuments({
    lockfile: parse(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")),
    root,
    importers: members.map(({ path }) => relative(root, path).split(sep).join("/")),
    tools,
  });
  // The callers block their thread while npm runs, so the server has its own.
  const worker = new Worker(new URL("server.mjs", import.meta.url), { workerData: documents });
  const [port] = await once(worker, "message");
  worker.unref();
  console.log(`Serving ${documents.size} packages of pnpm-lock.yaml on 127.0.0.1:${port}`);
  return {
    environment: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^p?npm_/iu.test(name)),
      ),
      npm_config_user_agent: "npm",
      npm_config_registry: `http://127.0.0.1:${port}/`,
      // Without this setting, npm asks the configured registry for the npmjs.org tarballs.
      npm_config_replace_registry_host: "never",
      // A registry for one scope, such as `@aws-sdk:registry` in ~/.npmrc, takes precedence over
      // the registry above. npm reads a missing file as an empty one, and refuses one path for both.
      npm_config_userconfig: join(import.meta.dirname, "no-user.npmrc"),
      npm_config_globalconfig: join(import.meta.dirname, "no-global.npmrc"),
    },
    publish: (tarball, changes = [{}]) => {
      const packed = packedVersion(tarball);
      for (const change of changes) {
        worker.postMessage({ ...packed, manifest: { ...packed.manifest, ...change } });
      }
    },
    close: () => worker.terminate(),
  };
};

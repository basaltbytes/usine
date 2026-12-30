#!/usr/bin/env node
// Stages a self-contained, production-only, zero-symlink, zero-native-binary
// @usine/server payload for embedding inside Usine Desktop installers.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startLockfileRegistry } from "../../../scripts/lockfile-registry/registry.mjs";
import {
  dependencyClosure,
  packPackages,
  publishedPackages,
  run,
} from "../../../scripts/packed-workspace.mjs";
import { nextSnapshotVersion } from "../../../scripts/release/next.mjs";

const SEMVER_PARTS_RE =
  /^(?<core>[0-9]+\.[0-9]+\.[0-9]+)(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const MANAGED_SERVER_ENTRIES = ["node_modules", "package.json", "package-lock.json"];
const ALLOWED_SERVER_ENTRIES = new Set(MANAGED_SERVER_ENTRIES);

const isRecord = (value) =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]";
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";

/**
 * Validates that `resolvedOut` is safe to clean and stage a bundled `@usine/server` payload into.
 * Rejects filesystem roots, symlinks, non-directories, and non-empty directories that do not carry
 * a private `usine-bundled-server` manifest or contain unexpected top-level entries.
 */
export function assertSafeServerOutputDir(resolvedOut) {
  const target = resolve(resolvedOut);
  if (target === parse(target).root) {
    throw new Error(`Refusing to stage server into filesystem root: ${target}`);
  }

  let st;
  try {
    st = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to stage server into non-directory or symlink path: ${target}`);
  }

  const entries = readdirSync(target);
  if (entries.length === 0) return;

  const pkgPath = join(target, "package.json");
  let pkgStat;
  try {
    pkgStat = lstatSync(pkgPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `Refusing to stage server into non-empty directory ${target}: missing package.json ownership marker (found: ${entries.slice(0, 5).join(", ")})`,
      );
    }
    throw error;
  }

  if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
    throw new Error(`Refusing to stage server into ${target}: package.json must be a regular file`);
  }

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Refusing to stage server into ${target}: invalid JSON in package.json: ${error?.message ?? String(error)}`,
      { cause: error },
    );
  }

  if (!isRecord(pkg) || pkg.name !== "usine-bundled-server" || pkg.private !== true) {
    throw new Error(
      `Refusing to stage server into non-owned directory ${target}: package.json must declare name "usine-bundled-server" and private: true`,
    );
  }

  for (const entry of entries) {
    if (!ALLOWED_SERVER_ENTRIES.has(entry)) {
      throw new Error(`Refusing to stage server into ${target}: unexpected entry '${entry}'`);
    }
  }

  if (entries.includes("node_modules")) {
    const nmStat = lstatSync(join(target, "node_modules"));
    if (nmStat.isSymbolicLink() || !nmStat.isDirectory()) {
      throw new Error(
        `Refusing to stage server into ${target}: 'node_modules' must be a real directory`,
      );
    }
  }

  if (entries.includes("package-lock.json")) {
    const lockStat = lstatSync(join(target, "package-lock.json"));
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
      throw new Error(
        `Refusing to stage server into ${target}: 'package-lock.json' must be a regular file`,
      );
    }
  }
}

/**
 * Resolves the target version for every package in `closure` given an optional requested
 * `@usine/server` version (stable, Next snapshot, or same-core prerelease).
 */
export function resolveStagedClosureVersions(closure, requestedVersion) {
  const serverMember = closure.find((member) => member.name === "@usine/server");
  if (!serverMember) {
    throw new Error("Workspace dependency closure is missing @usine/server");
  }

  if (!requestedVersion || requestedVersion === serverMember.version) {
    return closure.map((member) => ({
      ...member,
      baseVersion: member.version,
      version: member.version,
    }));
  }

  if (!isString(requestedVersion)) {
    throw new Error(`--version must be a valid SemVer string (got '${String(requestedVersion)}')`);
  }

  const match = SEMVER_PARTS_RE.exec(requestedVersion);
  if (!match?.groups) {
    throw new Error(`--version must be a valid SemVer string (got '${requestedVersion}')`);
  }

  const { core, prerelease, build } = match.groups;
  if (prerelease && !build) {
    if (prerelease.startsWith("next.")) {
      const expectedServerVersion = nextSnapshotVersion(serverMember.version, prerelease);
      if (expectedServerVersion !== requestedVersion) {
        throw new Error(
          `Requested Next version '${requestedVersion}' does not match @usine/server workspace version '${serverMember.version}' (expected '${expectedServerVersion}')`,
        );
      }
      return closure.map((member) => ({
        ...member,
        baseVersion: member.version,
        version: nextSnapshotVersion(member.version, prerelease),
      }));
    }

    const serverCore = serverMember.version.split("-")[0];
    if (core === serverCore) {
      return closure.map((member) => ({
        ...member,
        baseVersion: member.version,
        version: `${member.version.split("-")[0]}-${prerelease}`,
      }));
    }
  }

  throw new Error(
    `Requested version '${requestedVersion}' does not match @usine/server workspace version '${serverMember.version}'`,
  );
}

/**
 * Temporarily applies staged versions to each modified package manifest while running `fn`,
 * then restores every modified `package.json` byte-for-byte on return, error, or process exit.
 */
export function withStagedManifestVersions(stagedClosure, fn) {
  const pending = stagedClosure.filter((member) => member.version !== member.baseVersion);
  if (pending.length === 0) {
    return fn();
  }

  const originals = [];
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    let restoreError;
    for (let i = originals.length - 1; i >= 0; i--) {
      try {
        writeFileSync(originals[i].file, originals[i].raw);
      } catch (error) {
        if (!restoreError) restoreError = error;
      }
    }
    if (restoreError) throw restoreError;
  };

  process.once("exit", restore);
  try {
    for (const member of pending) {
      const file = join(member.path, "package.json");
      const raw = readFileSync(file);
      const manifest = JSON.parse(raw.toString("utf8"));
      originals.push({ file, raw });
      writeFileSync(file, `${JSON.stringify({ ...manifest, version: member.version }, null, 2)}\n`);
    }
    return fn();
  } finally {
    process.off("exit", restore);
    restore();
  }
}

// Unused third-party native packages stripped before shipping:
// - @anthropic-ai/claude-agent-sdk-*: 366 MB Bun executable; Claude runs from worker PATH.
// - @earendil-works/pi-tui/native: terminal clipboard/VT addons; headless server never loads them.
// - esbuild / @esbuild: optional peer of @earendil-works/chord unused by @usine/server.
const STRIPPED_PACKAGE_PREFIXES = ["@anthropic-ai/claude-agent-sdk-"];
const STRIPPED_EXACT_DIRS = [
  join("@earendil-works", "pi-tui", "native"),
  join("@earendil-works", "pi-coding-agent", "examples"),
  "esbuild",
  "@esbuild",
];

// Detects real native executables/shared libraries by file header magic bytes.
// Files such as quickjs-wasi/extensions/*/*.so contain WebAssembly (\0asm) and
// are intentionally permitted.
export function detectNativeBinaryKind(filePath) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(64);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 4) return null;

    const u32be = header.readUInt32BE(0);
    // Mach-O 32/64-bit (BE/LE) and universal fat binaries.
    if (
      u32be === 0xfeedface ||
      u32be === 0xcefaedfe ||
      u32be === 0xfeedfacf ||
      u32be === 0xcffaedfe ||
      u32be === 0xcafebabe ||
      u32be === 0xbebafeca
    ) {
      return "Mach-O";
    }
    // ELF executable / shared object.
    if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
      return "ELF";
    }
    // Windows PE/COFF (MZ header + PE\0\0 signature at e_lfanew).
    if (bytesRead >= 64 && header[0] === 0x4d && header[1] === 0x5a) {
      const peOffset = header.readUInt32LE(60);
      if (peOffset > 0 && peOffset < 4096) {
        const sig = Buffer.alloc(4);
        const sigRead = readSync(fd, sig, 0, 4, peOffset);
        if (sigRead === 4 && sig[0] === 0x50 && sig[1] === 0x45 && sig[2] === 0 && sig[3] === 0) {
          return "PE";
        }
      }
    }
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function shouldPruneFile(relPath, fileName) {
  if (
    fileName.endsWith(".map") ||
    fileName.endsWith(".d.ts") ||
    fileName.endsWith(".d.mts") ||
    fileName.endsWith(".d.cts")
  ) {
    return true;
  }
  const lower = fileName.toLowerCase();
  if (
    (lower.endsWith(".md") || lower.endsWith(".markdown")) &&
    !lower.startsWith("license") &&
    !lower.startsWith("notice") &&
    !lower.startsWith("copying")
  ) {
    return true;
  }
  // Drop TypeScript sources under external packages' src/ directories while keeping
  // @usine/* runtime files intact.
  if (
    !relPath.startsWith(join("node_modules", "@usine")) &&
    (fileName.endsWith(".ts") || fileName.endsWith(".tsx")) &&
    relPath.split("/").includes("src")
  ) {
    return true;
  }
  return false;
}

export function pruneStagedServer(stageDir) {
  const rootModules = join(stageDir, "node_modules");
  if (!existsSync(rootModules)) {
    throw new Error(`Missing node_modules inside staged server directory: ${stageDir}`);
  }

  for (const rel of STRIPPED_EXACT_DIRS) {
    rmSync(join(rootModules, rel), { recursive: true, force: true });
  }

  // Strip prefix-matched scoped packages (such as @anthropic-ai/claude-agent-sdk-*).
  const anthropicDir = join(rootModules, "@anthropic-ai");
  if (existsSync(anthropicDir)) {
    for (const entry of readdirSync(anthropicDir)) {
      const fullPkg = `@anthropic-ai/${entry}`;
      if (STRIPPED_PACKAGE_PREFIXES.some((prefix) => fullPkg.startsWith(prefix))) {
        rmSync(join(anthropicDir, entry), { recursive: true, force: true });
      }
    }
  }

  let removedFiles = 0;
  let removedDirs = 0;

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        rmSync(full, { force: true });
        removedFiles += 1;
        continue;
      }
      if (st.isDirectory()) {
        if (entry.name === ".bin" || entry.name === "ai-docs") {
          rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
          continue;
        }
        walk(full);
        if (readdirSync(full).length === 0) {
          rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
        }
        continue;
      }
      const rel = relative(stageDir, full).replaceAll("\\", "/");
      if (shouldPruneFile(rel, entry.name)) {
        rmSync(full, { force: true });
        removedFiles += 1;
      }
    }
  };

  walk(rootModules);
  rmSync(join(stageDir, "package-lock.json"), { force: true });
  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify({ name: "usine-bundled-server", private: true, type: "module" }, null, 2)}\n`,
  );

  return { removedFiles, removedDirs };
}

export function verifyStagedServer(stageDir) {
  const requiredPaths = [
    join("node_modules", "@usine", "server", "dist", "main.js"),
    join("node_modules", "@usine", "server", "package.json"),
    join("node_modules", "@usine", "web", "dist", "index.html"),
    join("node_modules", "@usine", "api", "dist", "contract.txt"),
    join("node_modules", "@usine", "engine", "drizzle"),
  ];
  for (const rel of requiredPaths) {
    if (!existsSync(join(stageDir, rel))) {
      throw new Error(`Staged server is missing required asset: ${rel}`);
    }
  }

  let fileCount = 0;
  const symlinks = [];
  const nativeBinaries = [];

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(stageDir, full).replaceAll("\\", "/");
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      fileCount += 1;
      const kind = detectNativeBinaryKind(full);
      if (kind !== null) {
        nativeBinaries.push(`${rel} (${kind})`);
      }
    }
  };
  walk(stageDir);

  if (symlinks.length > 0) {
    throw new Error(`Staged server contains symlinks: ${symlinks.slice(0, 10).join(", ")}`);
  }
  if (nativeBinaries.length > 0) {
    throw new Error(
      `Staged server contains unexpected native binaries: ${nativeBinaries.slice(0, 10).join(", ")}`,
    );
  }

  return { fileCount };
}

/**
 * Verifies that every staged workspace package, every `@usine/server` dependency pin (including
 * `@usine/gateway`), and `@usine/web`'s build metadata match `stagedClosure`.
 */
export function verifyStagedVersions(stageDir, stagedClosure) {
  const serverMember = stagedClosure.find((member) => member.name === "@usine/server");
  if (!serverMember) {
    throw new Error("Workspace dependency closure is missing @usine/server");
  }
  const gatewayMember = stagedClosure.find((member) => member.name === "@usine/gateway");
  if (!gatewayMember) {
    throw new Error("Workspace dependency closure is missing @usine/gateway");
  }

  const expectedServerVersion = serverMember.version;
  const expectedGatewayVersion = gatewayMember.version;

  const serverPkgPath = join(stageDir, "node_modules", "@usine", "server", "package.json");
  const serverPkg = JSON.parse(readFileSync(serverPkgPath, "utf8"));
  if (!isRecord(serverPkg) || serverPkg.version !== expectedServerVersion) {
    throw new Error(
      `Staged @usine/server version mismatch: expected '${expectedServerVersion}', got '${String(serverPkg?.version)}'`,
    );
  }

  const serverDeps = isRecord(serverPkg.dependencies) ? serverPkg.dependencies : {};
  if (serverDeps["@usine/gateway"] !== expectedGatewayVersion) {
    throw new Error(
      `Staged @usine/server pins @usine/gateway '${String(serverDeps["@usine/gateway"])}', expected '${expectedGatewayVersion}'`,
    );
  }

  for (const member of stagedClosure) {
    const memberPkgPath = join(stageDir, "node_modules", ...member.name.split("/"), "package.json");
    if (!existsSync(memberPkgPath)) {
      throw new Error(`Staged package manifest missing for ${member.name}: ${memberPkgPath}`);
    }
    const memberPkg = JSON.parse(readFileSync(memberPkgPath, "utf8"));
    if (!isRecord(memberPkg) || memberPkg.version !== member.version) {
      throw new Error(
        `Staged ${member.name} version mismatch: expected '${member.version}', got '${String(memberPkg?.version)}'`,
      );
    }
    if (Object.hasOwn(serverDeps, member.name) && serverDeps[member.name] !== member.version) {
      throw new Error(
        `Staged @usine/server pins ${member.name} '${String(serverDeps[member.name])}', expected '${member.version}'`,
      );
    }
  }

  const webBuildJsonPath = join(stageDir, "node_modules", "@usine", "web", "dist", "build.json");
  if (existsSync(webBuildJsonPath)) {
    const buildMeta = JSON.parse(readFileSync(webBuildJsonPath, "utf8"));
    if (!isRecord(buildMeta) || buildMeta.version !== expectedServerVersion) {
      throw new Error(
        `Staged @usine/web dist/build.json version mismatch: expected '${expectedServerVersion}', got '${String(buildMeta?.version)}'`,
      );
    }
  }

  return { version: expectedServerVersion, gatewayVersion: expectedGatewayVersion };
}

/** Installs the packed `tarballs` in `stageDir` with npm, without running an install script. */
export function installPackedServer(stageDir, tarballs, environment) {
  run(
    "npm",
    [
      "install",
      "--omit=dev",
      "--no-bin-links",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...tarballs,
    ],
    stageDir,
    environment,
  );
}

/**
 * Stages the packed `@usine/server` and its workspace packages into `outDir`, with every external
 * package at the version that `pnpm-lock.yaml` resolves for them.
 */
export async function stageServerBundle({
  outDir,
  version,
  nodeBin = process.execPath,
  smoke = true,
}) {
  if (version && !SEMVER_PARTS_RE.test(version)) {
    throw new Error(`--version must be a valid SemVer string (got '${version}')`);
  }

  const resolvedOut = resolve(outDir);
  assertSafeServerOutputDir(resolvedOut);

  const published = publishedPackages();
  const closure = dependencyClosure(published, ["@usine/server"]);
  const stagedClosure = resolveStagedClosureVersions(closure, version);

  const workDir = mkdtempSync(join(tmpdir(), "usine-stage-server-"));
  const tarballsDir = join(workDir, "tarballs");
  mkdirSync(tarballsDir, { recursive: true });

  let registry;
  try {
    registry = await startLockfileRegistry({ members: stagedClosure });
    const packed = withStagedManifestVersions(stagedClosure, () =>
      packPackages(stagedClosure, tarballsDir),
    );
    const tarballs = stagedClosure.map(({ name }) => packed.get(name));

    assertSafeServerOutputDir(resolvedOut);
    mkdirSync(resolvedOut, { recursive: true });
    for (const entry of MANAGED_SERVER_ENTRIES) {
      rmSync(join(resolvedOut, entry), { recursive: true, force: true });
    }
    writeFileSync(
      join(resolvedOut, "package.json"),
      JSON.stringify({ name: "usine-bundled-server", private: true, type: "module" }),
    );

    installPackedServer(resolvedOut, tarballs, registry.environment);

    const pruned = pruneStagedServer(resolvedOut);
    const verified = verifyStagedServer(resolvedOut);
    const versions = verifyStagedVersions(resolvedOut, stagedClosure);

    if (smoke) {
      const entry = join(resolvedOut, "node_modules", "@usine", "server", "dist", "main.js");
      const check = spawnSync(nodeBin, [entry, "--version"], {
        cwd: resolvedOut,
        encoding: "utf8",
      });
      if (check.status !== 0) {
        throw new Error(
          `Staged server smoke check failed (exit ${check.status}): ${check.stderr || check.stdout}`,
        );
      }
      const reported = check.stdout.trim();
      if (reported !== versions.version) {
        throw new Error(
          `Staged server reported version '${reported}', expected '${versions.version}'`,
        );
      }
      const serverPkg = JSON.parse(
        readFileSync(join(resolvedOut, "node_modules", "@usine", "server", "package.json"), "utf8"),
      );
      if (serverPkg.dependencies?.["@usine/gateway"] !== versions.gatewayVersion) {
        throw new Error(
          `Staged server smoke check @usine/gateway pin mismatch: got '${String(serverPkg.dependencies?.["@usine/gateway"])}', expected '${versions.gatewayVersion}'`,
        );
      }
    }

    return {
      outDir: resolvedOut,
      version: versions.version,
      gatewayVersion: versions.gatewayVersion,
      packageCount: stagedClosure.length,
      fileCount: verified.fileCount,
      removedFiles: pruned.removedFiles,
      removedDirs: pruned.removedDirs,
    };
  } finally {
    await registry?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = { smoke: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--out-dir":
        args.outDir = argv[++i];
        break;
      case "--version":
        args.version = argv[++i];
        break;
      case "--node-bin":
        args.nodeBin = argv[++i];
        break;
      case "--no-smoke":
        args.smoke = false;
        break;
      case "-h":
      case "--help":
        console.log(
          "Usage: stage-server.mjs --out-dir <dir> [--version <semver>] [--node-bin <path>] [--no-smoke]",
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!args.outDir) {
    throw new Error("--out-dir is required");
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await stageServerBundle(parseArgs(process.argv.slice(2)));
  console.log(
    `Staged @usine/server ${result.version} (@usine/gateway ${result.gatewayVersion}, ${result.packageCount} workspace packages, ${result.fileCount} files; pruned ${result.removedFiles} files and ${result.removedDirs} dirs) into ${result.outDir}`,
  );
}

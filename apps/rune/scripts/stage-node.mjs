#!/usr/bin/env node
// Downloads (or reads from cache/local path), SHA-256 verifies, and stages the
// pinned Node.js runtime executable (without npm/corepack/headers/symlinks) for
// native Usine Desktop installers.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_MANIFEST = resolve(import.meta.dirname, "../packaging/node-runtime.json");
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const NODE_STAGE_MARKER = ".usine-node-stage.json";
const NODE_STAGE_OWNER = "apps/rune/scripts/stage-node.mjs";
const MANAGED_NODE_ENTRIES = ["bin", "node.exe", "LICENSE", NODE_STAGE_MARKER];
const ALLOWED_NODE_ENTRIES = new Set(MANAGED_NODE_ENTRIES);
const ALLOWED_NODE_BIN_ENTRIES = new Set(["node"]);

const isRecord = (value) =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]";
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";

/**
 * Validates that `resolvedOut` is safe to clean and stage a Node.js runtime into.
 * Rejects filesystem roots, symlinks, non-directories, and non-empty directories that
 * lack this script's ownership marker or contain unexpected entries.
 */
export function assertSafeNodeOutputDir(resolvedOut) {
  const target = resolve(resolvedOut);
  if (target === parse(target).root) {
    throw new Error(`Refusing to stage Node.js into filesystem root: ${target}`);
  }

  let st;
  try {
    st = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to stage Node.js into non-directory or symlink path: ${target}`);
  }

  const entries = readdirSync(target);
  if (entries.length === 0) return;

  const markerPath = join(target, NODE_STAGE_MARKER);
  let markerStat;
  try {
    markerStat = lstatSync(markerPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `Refusing to stage Node.js into non-empty directory ${target}: missing ownership marker ${NODE_STAGE_MARKER} (found: ${entries.slice(0, 5).join(", ")})`,
      );
    }
    throw error;
  }

  if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw new Error(
      `Refusing to stage Node.js into ${target}: ${NODE_STAGE_MARKER} must be a regular file`,
    );
  }

  let marker;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Refusing to stage Node.js into ${target}: invalid JSON in ${NODE_STAGE_MARKER}: ${error?.message ?? String(error)}`,
      { cause: error },
    );
  }

  if (!isRecord(marker) || marker.stagedBy !== NODE_STAGE_OWNER) {
    throw new Error(
      `Refusing to stage Node.js into ${target}: ${NODE_STAGE_MARKER} does not identify ${NODE_STAGE_OWNER}`,
    );
  }

  for (const entry of entries) {
    if (!ALLOWED_NODE_ENTRIES.has(entry)) {
      throw new Error(`Refusing to stage Node.js into ${target}: unexpected entry '${entry}'`);
    }
  }

  if (entries.includes("bin")) {
    const binPath = join(target, "bin");
    const binStat = lstatSync(binPath);
    if (binStat.isSymbolicLink() || !binStat.isDirectory()) {
      throw new Error(`Refusing to stage Node.js into ${target}: 'bin' must be a real directory`);
    }
    for (const binEntry of readdirSync(binPath)) {
      if (!ALLOWED_NODE_BIN_ENTRIES.has(binEntry)) {
        throw new Error(
          `Refusing to stage Node.js into ${target}: unexpected entry 'bin/${binEntry}'`,
        );
      }
      const binEntryStat = lstatSync(join(binPath, binEntry));
      if (binEntryStat.isSymbolicLink() || !binEntryStat.isFile()) {
        throw new Error(
          `Refusing to stage Node.js into ${target}: 'bin/${binEntry}' must be a regular file`,
        );
      }
    }
  }

  for (const fileEntry of ["node.exe", "LICENSE"]) {
    if (!entries.includes(fileEntry)) continue;
    const fileStat = lstatSync(join(target, fileEntry));
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(
        `Refusing to stage Node.js into ${target}: '${fileEntry}' must be a regular file`,
      );
    }
  }
}

export function loadNodeManifest(manifestPath = DEFAULT_MANIFEST) {
  const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`Invalid Node.js runtime manifest: ${manifestPath}`);
  }
  if (!isString(raw.version) || !SEMVER_RE.test(raw.version)) {
    throw new Error(`Node.js runtime manifest has invalid version: ${String(raw.version)}`);
  }
  if (!isRecord(raw.targets)) {
    throw new Error("Node.js runtime manifest is missing targets");
  }
  for (const [target, spec] of Object.entries(raw.targets)) {
    if (!isRecord(spec) || !isString(spec.filename) || !spec.filename.includes(`v${raw.version}`)) {
      throw new Error(`Node.js target ${target} filename must match version v${raw.version}`);
    }
    if (!isString(spec.sha256) || !SHA256_RE.test(spec.sha256)) {
      throw new Error(`Node.js target ${target} has invalid sha256 digest`);
    }
  }
  return raw;
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in staged Node.js directory: ${full}`);
    }
    if (st.isDirectory()) {
      assertNoSymlinks(full);
    }
  }
}

function extractArchive(archivePath, extractDir) {
  if (archivePath.endsWith(".tar.gz")) {
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { stdio: "inherit" });
  } else if (archivePath.endsWith(".tar.xz")) {
    execFileSync("tar", ["-xJf", archivePath, "-C", extractDir], { stdio: "inherit" });
  } else if (archivePath.endsWith(".zip")) {
    if (process.platform === "darwin" && existsSync("/usr/bin/ditto")) {
      execFileSync("/usr/bin/ditto", ["-x", "-k", archivePath, extractDir], { stdio: "inherit" });
    } else if (process.platform === "win32") {
      execFileSync("tar.exe", ["-xf", archivePath, "-C", extractDir], { stdio: "inherit" });
    } else {
      execFileSync("unzip", ["-q", archivePath, "-d", extractDir], { stdio: "inherit" });
    }
  } else {
    throw new Error(`Unsupported Node.js archive format: ${archivePath}`);
  }
}

async function downloadFile(url, destination) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  await pipeline(response.body, createWriteStream(destination));
}

export async function stageNodeRuntime({
  target,
  outDir,
  cacheDir,
  archivePath,
  manifestPath = DEFAULT_MANIFEST,
}) {
  const resolvedOut = resolve(outDir);
  assertSafeNodeOutputDir(resolvedOut);

  const manifest = loadNodeManifest(manifestPath);
  const spec = manifest.targets[target];
  if (!spec) {
    throw new Error(
      `Unsupported Node.js target '${target}' (expected one of: ${Object.keys(manifest.targets).join(", ")})`,
    );
  }

  const NODE_VERSION = manifest.version;
  const workDir = mkdtempSync(join(tmpdir(), "usine-stage-node-"));

  try {
    let verifiedArchive = "";
    if (archivePath) {
      verifiedArchive = resolve(archivePath);
      if (!existsSync(verifiedArchive)) {
        throw new Error(`Local Node.js archive not found: ${verifiedArchive}`);
      }
      const actualSha = await sha256File(verifiedArchive);
      if (actualSha !== spec.sha256) {
        throw new Error(
          `SHA-256 mismatch for ${verifiedArchive}: expected ${spec.sha256}, got ${actualSha}`,
        );
      }
    } else {
      const cachedPath = cacheDir ? join(resolve(cacheDir), spec.filename) : "";
      if (cachedPath && existsSync(cachedPath)) {
        const actualSha = await sha256File(cachedPath);
        if (actualSha === spec.sha256) {
          verifiedArchive = cachedPath;
        } else {
          rmSync(cachedPath, { force: true });
        }
      }
      if (!verifiedArchive) {
        const url = `https://nodejs.org/dist/v${NODE_VERSION}/${spec.filename}`;
        const downloadTarget = join(workDir, spec.filename);
        console.log(`Downloading Node.js v${NODE_VERSION} for ${target}...`);
        await downloadFile(url, downloadTarget);
        const actualSha = await sha256File(downloadTarget);
        if (actualSha !== spec.sha256) {
          throw new Error(`SHA-256 mismatch for ${url}: expected ${spec.sha256}, got ${actualSha}`);
        }
        if (cachedPath) {
          mkdirSync(resolve(cacheDir), { recursive: true });
          const tmpCached = `${cachedPath}.${process.pid}.tmp`;
          copyFileSync(downloadTarget, tmpCached);
          renameSync(tmpCached, cachedPath);
          verifiedArchive = cachedPath;
        } else {
          verifiedArchive = downloadTarget;
        }
      }
    }

    const extractDir = join(workDir, "extract");
    mkdirSync(extractDir, { recursive: true });
    extractArchive(verifiedArchive, extractDir);

    const topEntries = readdirSync(extractDir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    if (topEntries.length !== 1) {
      throw new Error(
        `Expected a single top-level directory inside ${spec.filename}, found ${topEntries.length}`,
      );
    }
    const unpackedRoot = join(extractDir, topEntries[0].name);
    const isWindows = target.startsWith("windows-");

    assertSafeNodeOutputDir(resolvedOut);
    mkdirSync(resolvedOut, { recursive: true });
    for (const entry of MANAGED_NODE_ENTRIES) {
      rmSync(join(resolvedOut, entry), { recursive: true, force: true });
    }

    let binaryDest;
    if (isWindows) {
      const src = join(unpackedRoot, "node.exe");
      if (!existsSync(src)) {
        throw new Error(`node.exe not found inside ${spec.filename}`);
      }
      binaryDest = join(resolvedOut, "node.exe");
      copyFileSync(src, binaryDest);
    } else {
      const src = join(unpackedRoot, "bin", "node");
      if (!existsSync(src)) {
        throw new Error(`bin/node not found inside ${spec.filename}`);
      }
      mkdirSync(join(resolvedOut, "bin"), { recursive: true });
      binaryDest = join(resolvedOut, "bin", "node");
      copyFileSync(src, binaryDest);
      chmodSync(binaryDest, 0o755);
    }

    const licenseSrc = join(unpackedRoot, "LICENSE");
    if (existsSync(licenseSrc)) {
      copyFileSync(licenseSrc, join(resolvedOut, "LICENSE"));
      chmodSync(join(resolvedOut, "LICENSE"), 0o644);
    }

    const markerPath = join(resolvedOut, NODE_STAGE_MARKER);
    writeFileSync(
      markerPath,
      `${JSON.stringify({ stagedBy: NODE_STAGE_OWNER, version: manifest.version, target }, null, 2)}\n`,
      { mode: 0o644 },
    );
    chmodSync(markerPath, 0o644);

    assertNoSymlinks(resolvedOut);
    const size = statSync(binaryDest).size;
    return { version: NODE_VERSION, target, binary: binaryDest, size, sha256: spec.sha256 };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--target":
        args.target = argv[++i];
        break;
      case "--out-dir":
        args.outDir = argv[++i];
        break;
      case "--cache-dir":
        args.cacheDir = argv[++i];
        break;
      case "--archive":
        args.archivePath = argv[++i];
        break;
      case "--manifest":
        args.manifestPath = argv[++i];
        break;
      case "-h":
      case "--help":
        console.log(
          "Usage: stage-node.mjs --target <macos-arm64|macos-x64|linux-x64|linux-arm64|windows-x64|windows-arm64> --out-dir <dir> [--cache-dir <dir>] [--archive <path>] [--manifest <path>]",
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!args.target || !args.outDir) {
    throw new Error("--target and --out-dir are required");
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await stageNodeRuntime(parseArgs(process.argv.slice(2)));
  console.log(
    `Staged Node.js v${result.version} (${result.target}): ${result.binary} (${(result.size / (1024 * 1024)).toFixed(1)} MiB)`,
  );
}

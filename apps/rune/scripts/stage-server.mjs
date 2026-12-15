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
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dependencyClosure,
  packPackages,
  publishedPackages,
  run,
} from "../../../scripts/packed-workspace.mjs";

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/u;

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

export function stageServerBundle({ outDir, version, nodeBin = process.execPath, smoke = true }) {
  if (version && !SEMVER_RE.test(version)) {
    throw new Error(`--version must be a valid SemVer string (got '${version}')`);
  }

  const resolvedOut = resolve(outDir);
  const workDir = mkdtempSync(join(tmpdir(), "usine-stage-server-"));
  const tarballsDir = join(workDir, "tarballs");
  mkdirSync(tarballsDir, { recursive: true });

  const npmEnvironment = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^p?npm_/iu.test(name))),
    npm_config_user_agent: "npm",
  };

  try {
    const published = publishedPackages();
    const closure = dependencyClosure(published, ["@usine/server"]);
    const packed = packPackages(closure, tarballsDir);
    const tarballs = closure.map(({ name }) => packed.get(name));

    rmSync(resolvedOut, { recursive: true, force: true });
    mkdirSync(resolvedOut, { recursive: true });
    writeFileSync(
      join(resolvedOut, "package.json"),
      JSON.stringify({ name: "usine-bundled-server", private: true, type: "module" }),
    );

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
      resolvedOut,
      npmEnvironment,
    );

    const serverPkgPath = join(resolvedOut, "node_modules", "@usine", "server", "package.json");
    const serverPkg = JSON.parse(readFileSync(serverPkgPath, "utf8"));
    const stampedVersion = version || serverPkg.version;
    if (version && serverPkg.version !== version) {
      serverPkg.version = version;
      writeFileSync(serverPkgPath, `${JSON.stringify(serverPkg, null, 2)}\n`);
    }

    const pruned = pruneStagedServer(resolvedOut);
    const verified = verifyStagedServer(resolvedOut);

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
      if (reported !== stampedVersion) {
        throw new Error(
          `Staged server reported version '${reported}', expected '${stampedVersion}'`,
        );
      }
    }

    return {
      outDir: resolvedOut,
      version: stampedVersion,
      packageCount: closure.length,
      fileCount: verified.fileCount,
      removedFiles: pruned.removedFiles,
      removedDirs: pruned.removedDirs,
    };
  } finally {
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
  const result = stageServerBundle(parseArgs(process.argv.slice(2)));
  console.log(
    `Staged @usine/server ${result.version} (${result.packageCount} workspace packages, ${result.fileCount} files; pruned ${result.removedFiles} files and ${result.removedDirs} dirs) into ${result.outDir}`,
  );
}

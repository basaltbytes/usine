import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/u;
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const HEX64_PATTERN = /^[0-9a-f]{64}$/u;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

const TARGET_SUFFIXES = [
  ["-macos-arm64.zip", "macos-arm64"],
  ["-macos-arm64.dmg", "macos-arm64-dmg"],
  ["-macos-x64.zip", "macos-x64"],
  ["-macos-x64.dmg", "macos-x64-dmg"],
  ["-linux-x64.tar.gz", "linux-x64"],
  ["-linux-x64.tar.gz.sig", "linux-x64-sig"],
  ["-linux-x64.deb", "linux-x64-deb"],
  ["-linux-x64.rpm", "linux-x64-rpm"],
  ["-linux-arm64.tar.gz", "linux-arm64"],
  ["-linux-arm64.tar.gz.sig", "linux-arm64-sig"],
  ["-linux-arm64.deb", "linux-arm64-deb"],
  ["-linux-arm64.rpm", "linux-arm64-rpm"],
  ["-windows-x64.zip", "windows-x64"],
  ["-windows-x64-setup.exe", "windows-x64-setup"],
  ["-windows-arm64.zip", "windows-arm64"],
  ["-windows-arm64-setup.exe", "windows-arm64-setup"],
];

export function resolveTargetKey(filename, version) {
  const prefix = `usine-${version}`;
  if (!filename.startsWith(prefix)) return undefined;
  const suffix = filename.slice(prefix.length);
  for (const [expectedSuffix, key] of TARGET_SUFFIXES) {
    if (suffix === expectedSuffix) return key;
  }
  return undefined;
}

function collectArtifactFiles(rootDir) {
  const found = [];
  const seenNames = new Set();

  const walk = (currentDir) => {
    const entries = readdirSync(currentDir).sort();
    for (const entry of entries) {
      const fullPath = join(currentDir, entry);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to include symlink in release manifest: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`Refusing to include non-regular file in release manifest: ${fullPath}`);
      }
      if (entry === "SHA256SUMS") continue;
      if (seenNames.has(entry)) {
        throw new Error(`Duplicate artifact filename found in artifacts directory: ${entry}`);
      }
      seenNames.add(entry);
      found.push({ filename: entry, fullPath, size: stat.size });
    }
  };

  walk(rootDir);
  return found;
}

export function validateManifest(manifest) {
  if (manifest.schema !== 1) throw new Error(`Unsupported manifest schema: ${manifest.schema}`);
  if (manifest.app !== "usine") throw new Error(`Unexpected app: ${manifest.app}`);
  if (manifest.artifact !== "desktop") throw new Error(`Unexpected artifact: ${manifest.artifact}`);
  if (manifest.channel !== "stable" && manifest.channel !== "next") {
    throw new Error(`Invalid channel: ${manifest.channel}`);
  }
  const { release } = manifest;
  if (release.api_contract !== undefined && !/^[0-9a-f]{16}$/u.test(release.api_contract)) {
    throw new Error("Invalid API contract fingerprint");
  }
  if (!VERSION_PATTERN.test(release.version)) {
    throw new Error(`Invalid release.version: ${release.version}`);
  }
  if (!ISO_UTC_PATTERN.test(release.published_at)) {
    throw new Error(`Invalid release.published_at: ${release.published_at}`);
  }
  if (!release.notes_url.startsWith("https://github.com/")) {
    throw new Error(`Invalid release.notes_url: ${release.notes_url}`);
  }
  if (
    !Number.isInteger(release.rollout_percent) ||
    release.rollout_percent < 0 ||
    release.rollout_percent > 100
  ) {
    throw new Error(`Invalid release.rollout_percent: ${release.rollout_percent}`);
  }
  if (release.required !== true && release.required !== false) {
    throw new Error(`Invalid release.required: ${release.required}`);
  }
  const targetEntries = Object.entries(release.targets);
  if (targetEntries.length === 0) {
    throw new Error("Manifest release.targets must contain at least one target");
  }
  for (const [key, entry] of targetEntries) {
    if (!entry.url.startsWith("https://github.com/")) {
      throw new Error(`Invalid target URL for ${key}: ${entry.url}`);
    }
    if (!Number.isInteger(entry.size) || entry.size <= 0) {
      throw new Error(`Invalid target size for ${key}: ${entry.size}`);
    }
    if (!HEX64_PATTERN.test(entry.sha256)) {
      throw new Error(`Invalid target sha256 for ${key}: ${entry.sha256}`);
    }
  }
  if (!Array.isArray(release.distributions) || release.distributions.length === 0) {
    throw new Error("Manifest release.distributions must contain at least one entry");
  }
  if (!release.distributions.some(({ kind }) => kind === "direct")) {
    throw new Error("Manifest release.distributions must include a direct entry");
  }
  return manifest;
}

export function generateManifest({
  channel,
  version,
  apiContract,
  repo = "basaltbytes/usine",
  tag,
  artifactsDir,
  publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
  brewPublished = false,
  rolloutPercent = 100,
  required = false,
}) {
  if (channel !== "stable" && channel !== "next") {
    throw new Error(`--channel must be "stable" or "next", got "${channel}"`);
  }
  if (!VERSION_PATTERN.test(version ?? "")) {
    throw new Error(`--version must be a valid safe SemVer string, got "${version}"`);
  }
  if (channel === "next" && !version.includes("-next.")) {
    throw new Error(`next channel requires a -next. version, got "${version}"`);
  }
  if (channel === "stable" && (version.includes("-next.") || version.includes("-check."))) {
    throw new Error(`stable channel cannot publish prerelease version "${version}"`);
  }
  if (!REPO_PATTERN.test(repo ?? "")) {
    throw new Error(`--repo must be owner/name, got "${repo}"`);
  }
  const expectedTag = `desktop-v${version}`;
  if (tag !== expectedTag) {
    throw new Error(`--tag must equal "${expectedTag}", got "${tag}"`);
  }
  if (!ISO_UTC_PATTERN.test(publishedAt ?? "")) {
    throw new Error(
      `--published-at must be UTC ISO-8601 (YYYY-MM-DDTHH:MM:SSZ), got "${publishedAt}"`,
    );
  }
  if (!Number.isInteger(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) {
    throw new Error(
      `--rollout-percent must be an integer between 0 and 100, got "${rolloutPercent}"`,
    );
  }
  if (brewPublished && channel !== "stable") {
    throw new Error("--brew-published is only valid on the stable channel");
  }

  const rootStat = lstatSync(artifactsDir);
  if (!rootStat.isDirectory()) {
    throw new Error(`--artifacts-dir must be a directory: ${artifactsDir}`);
  }

  const files = collectArtifactFiles(artifactsDir);
  if (files.length === 0) {
    throw new Error(`No release artifacts found in ${artifactsDir}`);
  }

  const entries = [];
  const seenTargets = new Set();

  for (const { filename, fullPath, size } of files) {
    const key = resolveTargetKey(filename, version);
    if (!key) {
      throw new Error(
        `Unrecognized artifact filename "${filename}" for version "${version}" in ${artifactsDir}`,
      );
    }
    if (seenTargets.has(key)) {
      throw new Error(`Duplicate artifact for target "${key}": ${filename}`);
    }
    if (size <= 0) {
      throw new Error(`Refusing to include empty artifact "${filename}"`);
    }
    seenTargets.add(key);
    const sha256 = createHash("sha256").update(readFileSync(fullPath)).digest("hex");
    entries.push([
      key,
      {
        url: `https://github.com/${repo}/releases/download/${tag}/${filename}`,
        size,
        sha256,
      },
    ]);
  }

  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  const distributions = [{ kind: "direct" }];
  if (brewPublished) {
    distributions.push({
      kind: "brew",
      cask: "basaltbytes/tap/usine",
      version,
      command: "brew upgrade --cask basaltbytes/tap/usine",
    });
  }

  return validateManifest({
    schema: 1,
    app: "usine",
    artifact: "desktop",
    channel,
    release: {
      version,
      ...(apiContract !== undefined && { api_contract: apiContract }),
      published_at: publishedAt,
      notes_url: `https://github.com/${repo}/releases/tag/${tag}`,
      rollout_percent: rolloutPercent,
      required: Boolean(required),
      targets: Object.fromEntries(entries),
      distributions,
    },
  });
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      channel: { type: "string" },
      "api-contract": { type: "string" },
      version: { type: "string" },
      repo: { type: "string", default: "basaltbytes/usine" },
      tag: { type: "string" },
      "artifacts-dir": { type: "string" },
      out: { type: "string" },
      "published-at": { type: "string" },
      "brew-published": { type: "boolean", default: false },
      "rollout-percent": { type: "string", default: "100" },
      required: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (
    !values.channel ||
    !values.version ||
    !values.tag ||
    !values["artifacts-dir"] ||
    !values.out
  ) {
    console.error(
      "Usage: node .github/release/generate-manifest.mjs --channel <stable|next> --version <ver> --tag <desktop-v...> --artifacts-dir <dir> --out <file> [--api-contract <fingerprint>] [--repo owner/name] [--published-at <iso>] [--brew-published] [--rollout-percent <0-100>] [--required]",
    );
    process.exit(64);
  }

  if (!/^(?:0|[1-9]\d*)$/u.test(values["rollout-percent"])) {
    throw new Error(`Invalid --rollout-percent: ${values["rollout-percent"]}`);
  }

  const manifest = generateManifest({
    channel: values.channel,
    apiContract: values["api-contract"],
    version: values.version,
    repo: values.repo,
    tag: values.tag,
    artifactsDir: values["artifacts-dir"],
    publishedAt: values["published-at"],
    brewPublished: values["brew-published"],
    rolloutPercent: Number.parseInt(values["rollout-percent"], 10),
    required: values.required,
  });

  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(manifest, null, 2)}\n`);
}

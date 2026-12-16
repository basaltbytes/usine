import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { unknownPackages, unpublishedPackages } from "./registry.mjs";

const maxAttempts = 3;
const maxUploadTries = 8;
const uploadRetryDelayMs = 15_000;
const visibilityBudgetMs = 600_000;

const log = (event, fields) => console.log(JSON.stringify({ event, ...fields }));
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";

/**
 * Computes the next patch snapshot version for a base package version and prerelease suffix.
 */
export function nextSnapshotVersion(baseVersion, suffix) {
  const core = isString(baseVersion) ? baseVersion.split("-")[0] : "";
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(core) || !isString(suffix) || suffix.length === 0) {
    throw new Error(
      `Invalid snapshot version inputs: baseVersion=${JSON.stringify(baseVersion)}, suffix=${JSON.stringify(suffix)}`,
    );
  }
  const [major, minor, patch] = core.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}-${suffix}`;
}

export function assertPackageRepository({ name, repository }, directory) {
  const url = "git+https://github.com/basaltbytes/usine.git";
  if (repository?.url !== url) {
    throw new Error(`${name} must set repository.url to ${url}`);
  }
  const folder = directory.split(sep).join("/");
  if (repository.directory !== folder) {
    throw new Error(`${name} must set repository.directory to ${folder}`);
  }
}

export async function publishNext(
  { run, sha, runAttempt, packages, root },
  { command, wait, registry, warn },
) {
  for (const { file, manifest } of packages) {
    assertPackageRepository(manifest, relative(root, dirname(file)));
  }
  const unknown = await unknownPackages(
    packages.map(({ manifest }) => manifest.name),
    registry,
  );
  if (unknown.length > 0) {
    log("next_publish_unknown_packages", { packages: unknown });
    throw new Error(
      `Snapshot publish stopped: npm doesn't know ${unknown.join(", ")}. Trusted publishing can't create a package, so publish each one once by hand and add release.yml as its trusted publisher.`,
    );
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const suffix = `next.${run}.g${sha.slice(0, 7)}.${runAttempt}.${attempt}`;
    const versions = packages.map(({ file, manifest }) => {
      const version = nextSnapshotVersion(manifest.version, suffix);
      writeFileSync(file, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
      return { name: manifest.name, version };
    });
    log("next_publish_started", { attempt, suffix, packages: versions });
    const build = await command(["build"]);
    if (build.code !== 0) throw new Error(`Snapshot build failed (exit ${build.code})`);

    const reason = await publishPackages(packages, versions, { command, wait });
    if (reason === undefined) {
      const version = resolveServerVersion(versions);
      await waitUntilPublic(versions, { attempt, suffix, version }, { wait, registry, warn });
      return { version, versions, attempt, suffix };
    }
    if (attempt === maxAttempts) {
      log("next_publish_exhausted", { attempt, suffix, reason });
      throw new Error(
        `Snapshot publish failed after ${maxAttempts} attempts; inspect the logged versions on npm`,
      );
    }
    const delayMs = attempt * 15_000;
    log("next_publish_retry", { attempt, nextAttempt: attempt + 1, reason, delayMs });
    await wait(delayMs);
  }
}

// Publishes each package from its own folder. Returns the conflict reason that calls for a new
// snapshot with new versions, or `undefined` when every package is published. A 5xx from the
// transparency log retries the same package at the same version; any other failure throws.
async function publishPackages(packages, versions, { command, wait }) {
  const published = [];
  for (const [index, { file }] of packages.entries()) {
    const target = `${versions[index].name}@${versions[index].version}`;
    for (let tryNumber = 1; ; tryNumber++) {
      const result = await command(
        ["publish", "--tag", "next", "--no-git-checks", "--provenance"],
        { cwd: dirname(file) },
      );
      if (result.code === 0) break;
      if (/\bTLOG_CREATE_ENTRY_ERROR\b[^\n]*\(409\)/u.test(result.output))
        return "sigstore_conflict";
      if (/Cannot publish over previously staged version/iu.test(result.output)) {
        return "staged_version_conflict";
      }
      if (!/\bTLOG_CREATE_ENTRY_ERROR\b[^\n]*\(5\d\d\)/u.test(result.output)) {
        throw new Error(
          `Snapshot publish failed for ${target} (exit ${result.code}); see pnpm output`,
        );
      }
      if (tryNumber === maxUploadTries) {
        throw new Error(
          `Snapshot publish failed for ${target} after ${maxUploadTries} transparency log uploads; already published: ${published.join(", ") || "none"}`,
        );
      }
      log("next_publish_upload_retry", {
        package: target,
        try: tryNumber,
        delayMs: uploadRetryDelayMs,
      });
      await wait(uploadRetryDelayMs);
    }
    published.push(target);
  }
  return undefined;
}

function resolveServerVersion(versions) {
  return versions.find(({ name }) => name === "@usine/server")?.version ?? versions[0]?.version;
}

export function writeGitHubOutput(file, version) {
  if (!file || !version) return;
  if (/[\r\n]/u.test(version)) {
    throw new Error(`Invalid snapshot version for GITHUB_OUTPUT: ${JSON.stringify(version)}`);
  }
  appendFileSync(file, `server_version=${version}\n`);
}

// Runs only after `pnpm publish` succeeded, so a timeout means npm accepted every version but
// does not serve some of them yet. Republishing would collide with the accepted versions, so the
// job ends with a warning that names them instead of failing.
async function waitUntilPublic(versions, { attempt, suffix, version }, { wait, registry, warn }) {
  let waitedMs = 0;
  for (let check = 1; ; check++) {
    const pending = await unpublishedPackages(versions, registry);
    if (pending.length === 0) {
      log("next_publish_completed", {
        attempt,
        suffix,
        server_version: version,
        check,
        waitedMs,
      });
      return;
    }
    log("next_publish_not_public", { attempt, check, waitedMs, packages: pending });
    if (waitedMs >= visibilityBudgetMs) {
      log("next_publish_slow", {
        attempt,
        suffix,
        server_version: version,
        waitedMs,
        packages: pending,
      });
      const minutes = visibilityBudgetMs / 60_000;
      warn({
        title: "Snapshot versions not public yet",
        message: `npm accepted every snapshot, but ${pending.length} of ${versions.length} versions are not public after ${minutes} minutes: ${pending.join(", ")}`,
        summary: [
          "### Snapshot versions not public yet",
          "",
          `npm accepted every snapshot publish, but after ${minutes} minutes the registry does not serve these versions yet:`,
          "",
          ...pending.map((name) => `- \`${name}\``),
          "",
          "They become installable once npm serves them. The job does not republish them.",
          "",
        ].join("\n"),
      });
      return;
    }
    const delayMs = Math.min(5_000 + check * 5_000, 30_000, visibilityBudgetMs - waitedMs);
    await wait(delayMs);
    waitedMs += delayMs;
  }
}

// Reports through GitHub Actions: a warning annotation on the run and a section in the step summary.
function warn({ title, message, summary }) {
  process.stdout.write(`::warning title=${title}::${message}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

function command(args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "pnpm",
      args,
      { cwd, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) {
          reject(error);
        } else {
          resolve({ code: error?.code ?? 0, output: `${stdout}\n${stderr}` });
        }
      },
    );
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
  });
}

if (import.meta.main) {
  const [run, sha, runAttempt] = process.argv.slice(2);
  if (
    !/^[1-9]\d*$/u.test(run ?? "") ||
    !/^[0-9a-f]{7,40}$/u.test(sha ?? "") ||
    !/^[1-9]\d*$/u.test(runAttempt ?? "")
  ) {
    console.error("Usage: node scripts/release/next.mjs <run number> <commit sha> <run attempt>");
    process.exit(64);
  }
  const packages = JSON.parse(
    execFileSync("pnpm", ["list", "--recursive", "--depth", "-1", "--json"], { encoding: "utf8" }),
  )
    .filter((member) => member.private === false)
    .map(({ path }) => {
      const file = join(path, "package.json");
      return { file, manifest: JSON.parse(readFileSync(file, "utf8")) };
    });
  const result = await publishNext(
    { run, sha, runAttempt, packages, root: process.cwd() },
    {
      command,
      wait: setTimeout,
      registry: "https://registry.npmjs.org/",
      warn,
    },
  );
  writeGitHubOutput(process.env.GITHUB_OUTPUT, result.version);
}

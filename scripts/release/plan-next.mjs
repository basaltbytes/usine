import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateManifest } from "../../.github/release/generate-manifest.mjs";
import { nextSnapshot } from "../../.github/release/next-channel.mjs";

const desktopPackaging = new Set([
  "apps/rune/packaging/node-runtime.json",
  "apps/rune/scripts/build-linux-release.sh",
  "apps/rune/scripts/bundle-macos.sh",
  "apps/rune/scripts/package-linux.sh",
  "apps/rune/scripts/package-windows.ps1",
  "apps/rune/scripts/stage-node.mjs",
  "apps/rune/scripts/stage-server.mjs",
  ".github/release/Node.entitlements",
  ".github/release/Usine.entitlements",
  ".github/release/build-macos-dmg.sh",
  ".github/release/check-glibc-floor.sh",
  ".github/release/dmg-background.tiff",
  ".github/release/install-linux.sh",
  ".github/release/render-install-linux.sh",
  ".github/release/sign-linux.sh",
  ".github/release/sign-macos.sh",
  ".github/release/write-dmg-dsstore.py",
]);

function desktopInput(path) {
  if (
    desktopPackaging.has(path) ||
    path.startsWith("apps/rune/packaging/macos/") ||
    path.startsWith("apps/rune/packaging/linux/") ||
    path.startsWith("apps/rune/packaging/windows/")
  ) {
    return true;
  }
  if (!path.startsWith("apps/rune/")) return false;
  if (/\/(?:tests?|benches|examples|docs)\/|\/(?:\w+_)?tests?(?:_\w+)?\.rs$|\.md$/u.test(path))
    return false;
  return /\/(?:Cargo\.(?:toml|lock)|build\.rs)$|\/(?:src|assets|\.cargo)\//u.test(path);
}

const fingerprint = /^[0-9a-f]{16}$/u;

export function planNext({ cwd, sha, main, run, published, contract, eventName, event }) {
  const manual = eventName === "workflow_dispatch" && event.inputs?.channel === "next";
  const ci = event.workflow_run;
  const passed =
    eventName === "workflow_run" &&
    event.action === "completed" &&
    ci?.path === ".github/workflows/ci.yml" &&
    ci.event === "push" &&
    ci.head_repository?.full_name === "basaltbytes/usine" &&
    ci.head_branch === "main" &&
    ci.head_sha === sha &&
    ci.conclusion === "success";
  if (!manual && !passed)
    return { publish: false, reason: "no successful main push CI for this commit" };
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  if (sha !== main) return { publish: false, reason: "main has advanced" };
  if (git("rev-parse", "HEAD").trim() !== sha)
    throw new Error("Checkout does not match the release commit");
  if (!Number.isSafeInteger(run) || run <= 0) throw new Error("Invalid release run number");
  if (
    !fingerprint.test(contract) ||
    (published?.api_contract !== undefined && !fingerprint.test(published.api_contract))
  ) {
    throw new Error("Invalid API contract fingerprint");
  }
  if (manual) return { publish: true, reason: "manual Next release" };
  if (!published) return { publish: true, reason: "first Next release" };
  const previous = nextSnapshot(published.version);
  if (previous.run >= run) return { publish: false, reason: "run already published or superseded" };
  // The moving desktop-next tag can advance before the manifest upload finishes.
  // The versioned tag in the verified manifest identifies the app users can download.
  const tag = `refs/tags/desktop-v${published.version}`;
  const base = git("rev-parse", "--verify", `${tag}^{commit}`).trim();
  if (!base.startsWith(previous.commit))
    throw new Error("Published tag does not match the Next version");
  git("merge-base", "--is-ancestor", base, sha);
  if (base === sha) return { publish: false, reason: "commit already published" };
  const paths = git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    sha,
    "--",
    "apps/rune",
    ".github/release",
    ...(published.api_contract === undefined
      ? ["packages", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
      : []),
  ).split("\0");
  const input = paths.find(desktopInput);
  if (input) return { publish: true, reason: "desktop changed", input };
  if (published.api_contract === undefined) {
    // Older releases didn't record the fingerprint. A change to a potential
    // API input needs a first comparison point.
    const changed = paths.some(
      (path) =>
        /^(?:packages\/[^/]+\/(?:src\/|scripts\/|package\.json)|pnpm-)/u.test(path) &&
        !path.endsWith(".md"),
    );
    return {
      publish: changed,
      reason: changed ? "API inputs changed since a legacy release" : "desktop unchanged",
    };
  }
  if (published.api_contract !== contract) return { publish: true, reason: "API contract changed" };
  return { publish: false, reason: "desktop unchanged" };
}

function readChannel(directory) {
  const bytes = readFileSync(join(directory, "next.json"));
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const sumLines = readFileSync(join(directory, "SHA256SUMS"), "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  const nextEntries = sumLines.filter((line) => line.endsWith("  next.json"));
  if (nextEntries.length !== 1 || nextEntries[0] !== `${checksum}  next.json`) {
    throw new Error("Next channel manifest checksum mismatch");
  }
  const manifest = validateManifest(JSON.parse(bytes.toString("utf8")));
  if (manifest.channel !== "next") throw new Error("Expected a Next manifest");
  return manifest.release;
}

if (import.meta.main) {
  const directory = process.argv[2];
  const published = directory === "--bootstrap" ? undefined : readChannel(directory);
  const contract = readFileSync("packages/api/dist/contract.txt", "utf8").trim();
  const sha = process.env.GITHUB_SHA;
  const decision = planNext({
    cwd: process.cwd(),
    eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
    sha,
    main: process.env.MAIN_SHA,
    run: Number(process.env.GITHUB_RUN_NUMBER),
    contract,
    published,
  });
  console.log(
    JSON.stringify({
      event: "next_release_plan",
      sha,
      contract,
      version: published?.version,
      ...decision,
    }),
  );
  appendFileSync(process.env.GITHUB_OUTPUT, `publish=${decision.publish}\n`);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Next desktop release\n\n${decision.publish ? "Publish" : "Skip"} \`${sha}\` (${decision.reason}).\n`,
  );
}

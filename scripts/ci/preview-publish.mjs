import { spawn } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const folders = ["./apps/server", "./apps/web", "./packages/*"];

// After a 500, `pkg-pr-new` sends the same request again, and pkg.pr.new refuses it with one of
// these messages even when the first request stored the packages.
const refusedRetry =
  /Server error \(500\)[\s\S]*(?:There is no workflow defined|Package already exists)/u;

// `--pnpm` packs with pnpm, which resolves the `catalog:` and `workspace:` references.
function publish() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "pnpm",
      [
        "exec",
        "pkg-pr-new",
        "publish",
        "--pnpm",
        "--no-template",
        "--packageManager=pnpm",
        ...folders,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        process[name].write(chunk);
      });
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

function publicPackages() {
  return folders
    .flatMap((pattern) => globSync(join(pattern, "package.json")))
    .map((file) => JSON.parse(readFileSync(file, "utf8")))
    .filter((manifest) => !manifest.private)
    .map(({ name }) => name);
}

async function missingPreviews(names, { service, repository, sha }) {
  const missing = await Promise.all(
    names.map(async (name) => {
      const url = new URL(`/${repository}/${name}@${sha}`, service);
      const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
      return response.ok ? [] : [`${url} (HTTP ${response.status})`];
    }),
  );
  return missing.flat();
}

const { GITHUB_REPOSITORY: repository, PREVIEW_SHA: sha } = process.env;
if (!repository || !sha) {
  console.error("preview-publish.mjs needs GITHUB_REPOSITORY and PREVIEW_SHA");
  process.exit(64);
}

const { code, output } = await publish();
process.exitCode = code;
if (code !== 0 && refusedRetry.test(output)) {
  const names = publicPackages();
  // `pkg-pr-new` reads the same variable.
  const service = process.env.API_URL ?? "https://pkg.pr.new";
  const missing = await missingPreviews(names, { service, repository, sha });
  if (names.length > 0 && missing.length === 0) {
    console.log(
      `::warning title=pkg.pr.new answered an error::All ${names.length} packages have a preview at ${sha}, so the job passes.`,
    );
    process.exitCode = 0;
  } else {
    console.error(
      `pkg.pr.new answered an error, and ${missing.length} of ${names.length} packages have no preview at ${sha}:\n${missing.join("\n")}`,
    );
  }
}

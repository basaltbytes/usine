// Runs CI jobs on single-use GCP Spot VMs that register as GitHub just-in-time runners.
//
//   node scripts/ci/gcp-runners.mjs provision   creates one VM per leg and writes `<leg>=<label>`
//                                               to $GITHUB_OUTPUT for each VM it created
//   node scripts/ci/gcp-runners.mjs cleanup     deletes the VMs of this run attempt
//
// Both read GCP_PROJECT, GITHUB_RUN_ID, and GITHUB_RUN_ATTEMPT. provision also reads
// GITHUB_REPOSITORY and RUNNER_JIT_TOKEN. A leg without an output runs on ubuntu-latest.
// docs/ci-runners.md describes the GCP project and the repository settings.
import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const legs = ["static", "web", "server", "engine", "rest"];

const zones = ["europe-west1-b", "europe-west1-c", "europe-west1-d"];

/** Returns the machine types to try for `leg`, fastest first. */
export const machineTypes = (leg) =>
  leg === "static"
    ? ["c2d-standard-8", "c3-standard-8", "n2-standard-8"]
    : ["c3-standard-8", "c2d-standard-8", "n2-standard-8"];

/** Returns the name of the VM of `leg`, which is also the only label of its runner. */
export const vmName = ({ runId, attempt, leg }) => `ci-${runId}-${attempt}-${leg}`;

/** Returns whether gcloud's stderr reports a regional quota, which every zone of the region shares. */
export const isQuotaError = (stderr) => /QUOTA_EXCEEDED|Quota .* exceeded/iu.test(stderr);

/**
 * Returns the `gcloud` arguments that create a Spot VM without a service account, which GCP
 * deletes when it stops or after 20 minutes.
 */
export const createArguments = ({ vm, project, zone, machineType, leg, runId, attempt, files }) => [
  "compute",
  "instances",
  "create",
  vm,
  `--project=${project}`,
  `--zone=${zone}`,
  `--machine-type=${machineType}`,
  "--image-family=usine-runner",
  `--image-project=${project}`,
  "--boot-disk-size=40GB",
  "--boot-disk-type=pd-balanced",
  "--provisioning-model=SPOT",
  "--max-run-duration=20m",
  "--instance-termination-action=DELETE",
  "--no-service-account",
  "--no-scopes",
  `--labels=gh-run-id=${runId},gh-run-attempt=${attempt},gh-job=${leg}`,
  `--metadata-from-file=jit-config=${files.jit},startup-script=${files.startup}`,
  "--quiet",
];

/** Returns the `gcloud compute instances list` filter that matches exactly one run attempt's VMs. */
export const cleanupFilter = ({ runId, attempt }) =>
  `labels.gh-run-id=${runId} AND labels.gh-run-attempt=${attempt}`;

/**
 * Creates the VM of `leg` in the first machine type and zone with capacity. A quota error skips the
 * machine type's other zones. Returns the VM's name, or undefined when no JIT configuration or VM
 * could be created.
 *
 * `generateJitConfig(vm)` rejects when GitHub issues no configuration; `createVm({ machineType,
 * zone })` resolves `{ ok, stderr }`.
 */
export const provisionLeg = async ({ leg, vm, generateJitConfig, createVm, log }) => {
  try {
    await generateJitConfig(vm);
  } catch (error) {
    log(`::warning::${leg}: no JIT runner configuration (${error.message}); using ubuntu-latest.`);
    return undefined;
  }
  for (const machineType of machineTypes(leg)) {
    for (const zone of zones) {
      const { ok, stderr } = await createVm({ machineType, zone });
      if (ok) {
        log(`${leg}: created ${vm} (${machineType} in ${zone}).`);
        return vm;
      }
      if (isQuotaError(stderr)) {
        log(`${leg}: ${machineType} quota exceeded in the region; trying the next machine type.`);
        break;
      }
      log(`${leg}: could not create ${vm} (${machineType} in ${zone}): ${stderr.trim()}`);
    }
  }
  log(`::warning::${leg}: no Spot VM could be created; using ubuntu-latest.`);
  return undefined;
};

const run = promisify(execFile);

const gcloud = async (args) => {
  try {
    const { stdout } = await run("gcloud", args, { timeout: 120_000, maxBuffer: 1 << 20 });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    return { ok: false, stdout: "", stderr: String(error.stderr || error.message) };
  }
};

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const provision = async () => {
  const project = required("GCP_PROJECT");
  const repository = required("GITHUB_REPOSITORY");
  const token = required("RUNNER_JIT_TOKEN");
  const runId = required("GITHUB_RUN_ID");
  const attempt = required("GITHUB_RUN_ATTEMPT");
  const output = required("GITHUB_OUTPUT");
  const directory = mkdtempSync(join(tmpdir(), "gcp-runners-"));
  try {
    const startup = fileURLToPath(new URL("gcp-runner-startup.sh", import.meta.url));
    const generateJitConfig = async (vm) => {
      const response = await fetch(
        `https://api.github.com/repos/${repository}/actions/runners/generate-jitconfig`,
        {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            name: vm,
            runner_group_id: 1,
            labels: [vm],
            work_folder: "_work",
          }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const { encoded_jit_config: config = "" } = await response.json();
      if (config === "") throw new Error("GitHub returned no configuration");
      console.log(`::add-mask::${config}`);
      return config;
    };
    const labels = await Promise.all(
      legs.map((leg) => {
        const vm = vmName({ runId, attempt, leg });
        const jit = join(directory, `${leg}.jit`);
        return provisionLeg({
          leg,
          vm,
          generateJitConfig: async (name) =>
            writeFileSync(jit, await generateJitConfig(name), { mode: 0o600 }),
          createVm: ({ machineType, zone }) =>
            gcloud(
              createArguments({
                vm,
                project,
                zone,
                machineType,
                leg,
                runId,
                attempt,
                files: { jit, startup },
              }),
            ),
          log: console.log,
        });
      }),
    );
    legs.forEach((leg, index) => {
      if (labels[index] !== undefined) appendFileSync(output, `${leg}=${labels[index]}\n`);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const cleanup = async () => {
  const project = required("GCP_PROJECT");
  const filter = cleanupFilter({
    runId: required("GITHUB_RUN_ID"),
    attempt: required("GITHUB_RUN_ATTEMPT"),
  });
  const list = await gcloud([
    "compute",
    "instances",
    "list",
    `--project=${project}`,
    `--filter=${filter}`,
    "--format=value(name,zone)",
  ]);
  if (!list.ok) throw new Error(`Could not list the runner VMs: ${list.stderr}`);
  const instances = list.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(([name]) => name);
  if (instances.length === 0) console.log("No runner VM is left.");
  await Promise.all(
    instances.map(async ([name, zone]) => {
      const deleted = await gcloud([
        "compute",
        "instances",
        "delete",
        name,
        `--project=${project}`,
        `--zone=${zone}`,
        "--quiet",
      ]);
      console.log(
        deleted.ok
          ? `Deleted ${name} in ${zone}.`
          : `::warning::Could not delete ${name} in ${zone}; GCP deletes it after its 20-minute run limit. ${deleted.stderr.trim()}`,
      );
    }),
  );
};

const main = async (command) => {
  if (command === "provision") await provision();
  else if (command === "cleanup") await cleanup();
  else throw new Error(`Unknown command: ${command}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv[2]);

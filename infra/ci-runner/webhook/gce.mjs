// Google Compute Engine REST API client for ephemeral Spot runner VMs.
import { machineTypesForJob } from "./config.mjs";

const COMPUTE_API_BASE = "https://compute.googleapis.com/compute/v1";
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

const OPERATION_POLL_INTERVAL_MS = 500;
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

export const renderExpectedEnv = ({ repository, runId, runAttempt }) =>
  [
    `EXPECTED_REPOSITORY=${repository}`,
    `EXPECTED_RUN_ID=${runId}`,
    `EXPECTED_RUN_ATTEMPT=${runAttempt}`,
    "",
  ].join("\n");

export const renderStartupScript = () => `#!/usr/bin/env bash
set -uo pipefail
trap 'poweroff' EXIT
curl -fsSL -H "Metadata-Flavor: Google" \\
  http://metadata.google.internal/computeMetadata/v1/instance/attributes/expected-env \\
  -o /run/usine-runner-expected.env || exit 1
chmod 0444 /run/usine-runner-expected.env
if [ -d /opt/hostedtoolcache/pnpm-store ]; then
  mkdir -p /opt/actions-runner/_work
  mv /opt/hostedtoolcache/pnpm-store /opt/actions-runner/_work/.pnpm-store
  chown -R runner:runner /opt/actions-runner/_work
fi
for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
runuser -l runner -c '
  set -euo pipefail
  export RUNNER_TOOL_CACHE=/opt/hostedtoolcache
  export ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/actions-runner/hooks/job-started.sh
  cd /opt/actions-runner
  jit=$(curl -fsSL -H "Metadata-Flavor: Google" \\
    http://metadata.google.internal/computeMetadata/v1/instance/attributes/jit-config)
  exec ./run.sh --jitconfig "$jit"
'
`;

export const buildInstanceBody = ({
  project,
  region,
  zone,
  machineType,
  runnerImage,
  network,
  subnet,
  vmName,
  labels,
  jitConfig,
  expectedEnv,
  startupScript,
  maxRunDurationSeconds = 1200,
}) => ({
  name: vmName,
  machineType: `zones/${zone}/machineTypes/${machineType}`,
  disks: [
    {
      boot: true,
      autoDelete: true,
      initializeParams: {
        sourceImage: `projects/${project}/global/images/${runnerImage}`,
        diskSizeGb: "40",
        diskType: `zones/${zone}/diskTypes/pd-balanced`,
      },
    },
  ],
  networkInterfaces: [
    {
      network: `projects/${project}/global/networks/${network}`,
      subnetwork: `projects/${project}/regions/${region}/subnetworks/${subnet}`,
      accessConfigs: [
        {
          name: "External NAT",
          type: "ONE_TO_ONE_NAT",
        },
      ],
    },
  ],
  tags: {
    items: ["ci-runner"],
  },
  scheduling: {
    provisioningModel: "SPOT",
    automaticRestart: false,
    onHostMaintenance: "TERMINATE",
    instanceTerminationAction: "DELETE",
    maxRunDuration: {
      seconds: String(maxRunDurationSeconds),
    },
  },
  serviceAccounts: [],
  labels,
  metadata: {
    items: [
      { key: "block-project-ssh-keys", value: "true" },
      { key: "enable-oslogin", value: "false" },
      { key: "jit-config", value: jitConfig },
      { key: "expected-env", value: expectedEnv },
      { key: "startup-script", value: startupScript },
    ],
  },
});

const extractErrorText = (payload) => {
  if (!payload) return "";
  const opErrors = payload?.error?.errors;
  if (Array.isArray(opErrors) && opErrors.length > 0) {
    return opErrors.map((entry) => `${entry.code ?? ""}: ${entry.message ?? ""}`).join("; ");
  }
  const message = payload?.error?.message ?? payload?.message ?? "";
  return String(message);
};

const isGlobalCpuQuotaError = (text) =>
  /CPUS_ALL_REGIONS/iu.test(text) && /QUOTA_EXCEEDED|Quota .* exceeded/iu.test(text);

const isQuotaError = (text) => /QUOTA_EXCEEDED|Quota .* exceeded/iu.test(text);

const isAlreadyExistsError = (status, text) =>
  status === 409 || /alreadyExists|already exists/iu.test(text);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const createGceClient = ({
  project,
  region,
  zones,
  network,
  subnet,
  runnerImage,
  maxRunDurationSeconds = 1200,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  nowImpl = Date.now,
  computeApiBase = COMPUTE_API_BASE,
  metadataTokenUrl = METADATA_TOKEN_URL,
  log = () => {},
}) => {
  let cachedToken = "";
  let tokenExpiresAtMs = 0;

  const getAccessToken = async () => {
    const now = nowImpl();
    if (cachedToken.length > 0 && now < tokenExpiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return cachedToken;
    }
    const response = await fetchImpl(metadataTokenUrl, {
      headers: { "metadata-flavor": "Google" },
    });
    if (!response.ok) {
      throw new Error(
        `Metadata access token request failed (${response.status}): ${await response.text()}`,
      );
    }
    const data = await response.json();
    const token = String(data?.access_token ?? "");
    const expiresInSeconds = Number(data?.expires_in ?? 300);
    if (token.length === 0) {
      throw new Error("Metadata token response missing access_token");
    }
    cachedToken = token;
    tokenExpiresAtMs = now + expiresInSeconds * 1000;
    return cachedToken;
  };

  const gceRequest = async (path, options = {}) => {
    const accessToken = await getAccessToken();
    const requestHeaders = {
      authorization: `Bearer ${accessToken}`,
      ...options.headers,
    };
    if (options.body) {
      requestHeaders["content-type"] = "application/json";
    }
    const response = await fetchImpl(`${computeApiBase}${path}`, {
      ...options,
      headers: requestHeaders,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json, text };
  };

  const deleteVm = async ({ zone, name }) => {
    const result = await gceRequest(
      `/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    if (result.status === 404) {
      return { deleted: false, notFound: true };
    }
    if (!result.ok) {
      throw new Error(`Failed to delete VM ${name} in ${zone} (${result.status}): ${result.text}`);
    }
    return { deleted: true, notFound: false };
  };

  const waitForZoneOperation = async ({ zone, operationName, deadlineMs }) => {
    while (nowImpl() < deadlineMs) {
      const result = await gceRequest(
        `/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/operations/${encodeURIComponent(operationName)}`,
      );
      if (!result.ok) {
        return { done: true, errorText: extractErrorText(result.json) || result.text };
      }
      const op = result.json;
      if (op?.status === "DONE") {
        if (op?.error) {
          return { done: true, errorText: extractErrorText(op) };
        }
        return { done: true, errorText: "" };
      }
      const remaining = deadlineMs - nowImpl();
      if (remaining <= 0) break;
      await sleepImpl(Math.min(OPERATION_POLL_INTERVAL_MS, remaining));
    }
    return { done: false, errorText: "" };
  };

  const listRunnerVms = async ({ filter = 'labels.ci-runner="true"' } = {}) => {
    const encodedFilter = encodeURIComponent(filter);
    const perZone = await Promise.all(
      zones.map(async (zone) => {
        const result = await gceRequest(
          `/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances?filter=${encodedFilter}`,
        );
        if (!result.ok) {
          throw new Error(`Failed to list VMs in ${zone} (${result.status}): ${result.text}`);
        }
        const items = Array.isArray(result.json?.items) ? result.json.items : [];
        return items.map((item) => ({
          name: String(item.name ?? ""),
          zone,
          status: String(item.status ?? ""),
          creationTimestamp: String(item.creationTimestamp ?? ""),
          labels: item.labels ?? {},
        }));
      }),
    );
    return perZone.flat();
  };

  const createRunnerVm = async ({
    vmName,
    job,
    repository,
    runId,
    runAttempt,
    jobId,
    jitConfig,
    deadlineMs,
    waitForOperation = true,
    zoneOffset = 0,
  }) => {
    const machineTypes = machineTypesForJob(job);
    const orderedZones =
      zones.length > 1 && zoneOffset > 0
        ? [...zones.slice(zoneOffset % zones.length), ...zones.slice(0, zoneOffset % zones.length)]
        : zones;
    const expectedEnv = renderExpectedEnv({ repository, runId, runAttempt });
    const startupScript = renderStartupScript();
    const labels = {
      "ci-runner": "true",
      "gh-run-id": String(runId),
      "gh-run-attempt": String(runAttempt),
      "gh-job": String(job),
      "gh-job-id": String(jobId),
    };

    let lastError = "";
    const deletedZones = new Set();
    for (const machineType of machineTypes) {
      for (const zone of orderedZones) {
        if (nowImpl() >= deadlineMs) {
          return { status: "deadline_exceeded", lastError };
        }
        const body = buildInstanceBody({
          project,
          region,
          zone,
          machineType,
          runnerImage,
          network,
          subnet,
          vmName,
          labels,
          jitConfig,
          expectedEnv,
          startupScript,
          maxRunDurationSeconds,
        });
        const insert = await gceRequest(
          `/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances`,
          { method: "POST", body: JSON.stringify(body) },
        );

        if (!insert.ok) {
          const errText = extractErrorText(insert.json) || insert.text;
          lastError = errText;
          if (isAlreadyExistsError(insert.status, errText)) {
            if (deletedZones.has(zone)) {
              // Prior failed operation left a deleting instance in this zone; try the next zone.
              continue;
            }
            return { status: "already_exists", zone, machineType, vmName };
          }
          if (isGlobalCpuQuotaError(errText)) {
            log("WARNING", "Global CPU quota reached during VM creation", {
              job,
              machineType,
              zone,
              vmName,
              error: errText,
            });
            return { status: "quota_exhausted", lastError: errText };
          }
          if (isQuotaError(errText)) {
            log("WARNING", "Machine type quota exceeded; trying next machine type", {
              job,
              machineType,
              zone,
              vmName,
              error: errText,
            });
            break;
          }
          log("WARNING", "GCE insert rejected; trying next zone", {
            job,
            machineType,
            zone,
            vmName,
            httpStatus: insert.status,
            error: errText,
          });
          continue;
        }

        if (!waitForOperation) {
          return { status: "pending", zone, machineType, vmName };
        }

        const operationName = String(insert.json?.name ?? "");
        if (operationName.length === 0) {
          return { status: "created", zone, machineType, vmName };
        }
        const waited = await waitForZoneOperation({ zone, operationName, deadlineMs });
        if (!waited.done) {
          return { status: "pending", zone, machineType, vmName };
        }
        if (waited.errorText.length === 0) {
          return { status: "created", zone, machineType, vmName };
        }

        lastError = waited.errorText;
        if (isAlreadyExistsError(0, waited.errorText)) {
          if (deletedZones.has(zone)) {
            continue;
          }
          return { status: "already_exists", zone, machineType, vmName };
        }
        if (isGlobalCpuQuotaError(waited.errorText)) {
          log("WARNING", "Global CPU quota reached in zone operation", {
            job,
            machineType,
            zone,
            vmName,
            error: waited.errorText,
          });
          return { status: "quota_exhausted", lastError: waited.errorText };
        }
        if (isQuotaError(waited.errorText)) {
          log(
            "WARNING",
            "Machine type quota exceeded in zone operation; trying next machine type",
            {
              job,
              machineType,
              zone,
              vmName,
              error: waited.errorText,
            },
          );
          break;
        }
        log("WARNING", "Zone operation failed; trying next zone", {
          job,
          machineType,
          zone,
          vmName,
          error: waited.errorText,
        });
        if (!/RESOURCE_POOL_EXHAUSTED/iu.test(waited.errorText)) {
          deletedZones.add(zone);
          try {
            await deleteVm({ zone, name: vmName });
          } catch {
            // Best-effort cleanup if GCE left a partially created instance behind.
          }
        }
      }
    }

    return { status: "failed", lastError };
  };

  return {
    createRunnerVm,
    listRunnerVms,
    deleteVm,
  };
};

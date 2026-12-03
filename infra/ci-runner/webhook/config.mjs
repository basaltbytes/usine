// Configuration and pure naming helpers for the ephemeral CI runner webhook service.

export const ALLOWED_JOBS = new Set(["static", "web", "server", "engine", "executor", "rest"]);

const RUNNER_LABEL_PATTERN = /^ci-(\d+)-(\d+)-(static|web|server|engine|executor|rest)$/u;

const DEFAULT_ZONES = ["europe-west1-b", "europe-west1-c", "europe-west1-d"];
const DEFAULT_WORKFLOW_PATH = ".github/workflows/ci.yml";
const DEFAULT_NETWORK = "ci-runners";
const DEFAULT_SUBNET = "ci-runners-eu-west1";
const DEFAULT_REGION = "europe-west1";

const readRequired = (env, key) => {
  const value = String(env[key] ?? "").trim();
  if (value.length === 0) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

const readPositiveInt = (env, key, fallback) => {
  const raw = String(env[key] ?? "").trim();
  if (raw.length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${key} must be a positive integer, got: ${raw}`);
  }
  return parsed;
};

const parseZones = (raw) => {
  const value = String(raw ?? "").trim();
  if (value.length === 0) return [...DEFAULT_ZONES];
  const zones = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (zones.length === 0) {
    throw new Error("GCP_ZONES must include at least one zone");
  }
  return zones;
};

export const loadConfig = (env = process.env) => ({
  port: readPositiveInt(env, "PORT", 8080),
  repository: readRequired(env, "GITHUB_REPOSITORY"),
  workflowPath: String(env.GITHUB_WORKFLOW_PATH ?? DEFAULT_WORKFLOW_PATH).trim(),
  githubToken: readRequired(env, "GITHUB_TOKEN"),
  webhookSecret: readRequired(env, "GITHUB_WEBHOOK_SECRET"),
  gcpProject: readRequired(env, "GCP_PROJECT"),
  gcpRegion: String(env.GCP_REGION ?? DEFAULT_REGION).trim(),
  gcpZones: parseZones(env.GCP_ZONES),
  gcpNetwork: String(env.GCP_NETWORK ?? DEFAULT_NETWORK).trim(),
  gcpSubnet: String(env.GCP_SUBNET ?? DEFAULT_SUBNET).trim(),
  gcpRunnerImage: readRequired(env, "GCP_RUNNER_IMAGE"),
  reaperServiceAccount: String(env.REAPER_SERVICE_ACCOUNT ?? "").trim(),
  reaperAudience: String(env.REAPER_AUDIENCE ?? env.SERVICE_URL ?? "").trim(),
  staleVmMinutes: readPositiveInt(env, "STALE_VM_MINUTES", 25),
  minQueuedAgeSeconds: readPositiveInt(env, "MIN_QUEUED_AGE_SECONDS", 60),
  maxQueuedAgeMinutes: readPositiveInt(env, "MAX_QUEUED_AGE_MINUTES", 15),
  maxActiveVms: readPositiveInt(env, "MAX_ACTIVE_VMS", 8),
  operationWaitMs: readPositiveInt(env, "OPERATION_WAIT_MS", 4500),
  reconcileBudgetMs: readPositiveInt(env, "RECONCILE_BUDGET_MS", 45_000),
  reconcileConcurrency: readPositiveInt(env, "RECONCILE_CONCURRENCY", 4),
  maxRunDurationSeconds: readPositiveInt(env, "MAX_RUN_DURATION_SECONDS", 1200),
});

export const parseRunnerLabel = (labels) => {
  if (!Array.isArray(labels)) return null;
  for (const raw of labels) {
    const label = String(raw ?? "").trim();
    const match = RUNNER_LABEL_PATTERN.exec(label);
    if (match) {
      return {
        label,
        runId: match[1],
        runAttempt: match[2],
        job: match[3],
      };
    }
  }
  return null;
};

export const machineTypesForJob = (job) => {
  if (job === "static" || job === "rest") {
    return ["c2d-standard-8", "c3-standard-8", "n2-standard-8"];
  }
  return ["c3-standard-8", "c2d-standard-8", "n2-standard-8"];
};

export const vmNameForJob = ({ runId, runAttempt, job, suffix = "" }) => {
  const cleanSuffix = String(suffix ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "")
    .slice(0, 8);
  const base = `ci-${runId}-${runAttempt}-${job}`;
  return cleanSuffix.length > 0 ? `${base}-${cleanSuffix}` : base;
};

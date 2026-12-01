// GitHub REST API client and authoritative workflow run trust verification.

const GITHUB_API_BASE = "https://api.github.com";
const DEPENDABOT_LOGIN = "dependabot[bot]";
const READ_RETRY_DELAYS_MS = [350, 700, 1200];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const isTrustedRun = (run, { repository, workflowPath }) => {
  if (!run) {
    return { trusted: false, reason: "missing_run" };
  }
  if (run.repository?.full_name !== repository) {
    return { trusted: false, reason: "repository_mismatch" };
  }
  if (workflowPath && run.path !== workflowPath) {
    return { trusted: false, reason: "workflow_path_mismatch" };
  }
  if (run.actor?.login === DEPENDABOT_LOGIN || run.triggering_actor?.login === DEPENDABOT_LOGIN) {
    return { trusted: false, reason: "dependabot_excluded" };
  }
  const headRepo = run.head_repository?.full_name ?? "";
  if (run.event === "push") {
    if (run.head_branch !== "main" || headRepo !== repository) {
      return { trusted: false, reason: "untrusted_push_branch" };
    }
    return { trusted: true, reason: "trusted_main_push" };
  }
  if (run.event === "workflow_dispatch") {
    if (headRepo !== repository) {
      return { trusted: false, reason: "untrusted_dispatch_repo" };
    }
    return { trusted: true, reason: "trusted_workflow_dispatch" };
  }
  if (run.event === "pull_request") {
    if (headRepo !== repository) {
      return { trusted: false, reason: "external_pull_request" };
    }
    return { trusted: true, reason: "trusted_same_repo_pull_request" };
  }
  return { trusted: false, reason: `unsupported_event:${String(run.event ?? "")}` };
};

export const createGitHubClient = ({
  token,
  repository,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  apiBase = GITHUB_API_BASE,
}) => {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "usine-ci-runner-webhook",
  };

  const requestJson = async (path, options = {}) => {
    const requestHeaders = { ...headers, ...options.headers };
    if (options.body) {
      requestHeaders["content-type"] = "application/json";
    }
    const response = await fetchImpl(`${apiBase}${path}`, {
      ...options,
      headers: requestHeaders,
    });
    if (!response.ok) {
      const text = await response.text();
      const error = new Error(
        `GitHub API ${options.method ?? "GET"} ${path} failed (${response.status}): ${text}`,
      );
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  };

  // GitHub webhooks can arrive before the REST API read replica exposes a brand-new run or job.
  const requestJsonWithNotFoundRetry = async (path) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await requestJson(path);
      } catch (error) {
        if (error?.status !== 404 || attempt >= READ_RETRY_DELAYS_MS.length) {
          throw error;
        }
        await sleepImpl(READ_RETRY_DELAYS_MS[attempt]);
      }
    }
  };

  return {
    getWorkflowRun: (runId) =>
      requestJsonWithNotFoundRetry(
        `/repos/${repository}/actions/runs/${encodeURIComponent(String(runId))}`,
      ),

    getWorkflowJob: (jobId) =>
      requestJsonWithNotFoundRetry(
        `/repos/${repository}/actions/jobs/${encodeURIComponent(String(jobId))}`,
      ),

    listActiveRuns: async (workflowPath = "") => {
      const workflowFile = String(workflowPath ?? "")
        .split("/")
        .at(-1)
        ?.trim();
      const basePath = workflowFile
        ? `/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs`
        : `/repos/${repository}/actions/runs`;
      const [queued, inProgress] = await Promise.all([
        requestJson(`${basePath}?status=queued&per_page=30`),
        requestJson(`${basePath}?status=in_progress&per_page=30`),
      ]);
      const byId = new Map();
      for (const run of [...(queued?.workflow_runs ?? []), ...(inProgress?.workflow_runs ?? [])]) {
        if (run?.id !== undefined) {
          byId.set(run.id, run);
        }
      }
      return [...byId.values()];
    },

    cancelWorkflowRun: async (runId) => {
      try {
        await requestJson(
          `/repos/${repository}/actions/runs/${encodeURIComponent(String(runId))}/cancel`,
          { method: "POST" },
        );
        return { cancelled: true, reason: "cancelled" };
      } catch (error) {
        if (error?.status === 403 || error?.status === 409) {
          return { cancelled: false, reason: `http_${error.status}` };
        }
        throw error;
      }
    },

    listAttemptJobs: async (runId, runAttempt) => {
      const data = await requestJson(
        `/repos/${repository}/actions/runs/${encodeURIComponent(String(runId))}/attempts/${encodeURIComponent(String(runAttempt))}/jobs?per_page=100`,
      );
      return Array.isArray(data?.jobs) ? data.jobs : [];
    },

    generateJitConfig: async ({ name, label }) => {
      const data = await requestJson(`/repos/${repository}/actions/runners/generate-jitconfig`, {
        method: "POST",
        body: JSON.stringify({
          name,
          runner_group_id: 1,
          labels: [label],
          work_folder: "_work",
        }),
      });
      const encodedJitConfig = String(data?.encoded_jit_config ?? "");
      if (encodedJitConfig.length === 0) {
        throw new Error("GitHub generate-jitconfig response missing encoded_jit_config");
      }
      return {
        encodedJitConfig,
        runnerId: data?.runner?.id ?? null,
      };
    },

    deleteRunner: async (runnerId) => {
      if (!runnerId) return;
      try {
        await requestJson(
          `/repos/${repository}/actions/runners/${encodeURIComponent(String(runnerId))}`,
          { method: "DELETE" },
        );
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    },
  };
};

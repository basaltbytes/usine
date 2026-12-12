import { fileURLToPath } from "node:url";
import { legPackages } from "./flake-gate.mjs";
import { failures } from "./flaky.mjs";

const label = "flaky-test";

const github = async (path, method = "GET", data) => {
  const { GITHUB_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY } = process.env;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
  });
  if (path === `labels/${label}` && response.status === 404) return null;
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

const ensureLabel = async () => {
  if (await github(`labels/${label}`)) return;
  try {
    await github("labels", "POST", { name: label, color: "fbca04" });
  } catch (error) {
    // Another leg can create the label between the lookup and the POST.
    if (!(await github(`labels/${label}`))) throw error;
  }
};

export const reportFailures = async (failed) => {
  if (!failed.size) return;
  await ensureLabel();
  const issues = [];
  for (let page = 1; ; page++) {
    const results = await github(`issues?state=all&labels=${label}&per_page=100&page=${page}`);
    issues.push(...results.filter((issue) => !issue.pull_request));
    if (results.length < 100) break;
  }
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  const url = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}`;
  for (const [name, runs] of failed) {
    const marker = `<!-- flaky-test: ${name} -->`;
    const issue = issues.find(({ body }) => body?.includes(marker));
    const links = [...runs].map(
      (run) => `[run ${run} (${run <= 2 ? "idle" : "under load"})](${url})`,
    );
    const entry = `- Workflow ${GITHUB_RUN_ID}, attempt ${GITHUB_RUN_ATTEMPT}: ${links.join(", ")}`;
    if (issue) {
      if (!issue.body.includes(entry)) {
        await github(`issues/${issue.number}`, "PATCH", {
          state: "open",
          body: `${issue.body}\n${entry}`,
        });
      }
    } else {
      await github("issues", "POST", {
        title: `Flaky test: ${name}`.slice(0, 256),
        labels: [label],
        body: `${marker}\n\nTiming test \`${name}\` failed in these runs.\n\n${entry}`,
      });
    }
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await reportFailures(failures(legPackages(process.argv[2])));
}

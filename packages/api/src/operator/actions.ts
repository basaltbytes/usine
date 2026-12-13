import { WorkflowRerun } from "@usine/core/ci";
import { Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import { UpgradeView } from "../upgrade.ts";
import { actionErrors, upgradeErrors } from "./errors.ts";
import { attemptPayload, runParams } from "./requests.ts";

export const acknowledged = Schema.Struct({ ok: Schema.Literal(true) }).annotate({
  title: "Acknowledgement",
  description: "The request was accepted. An asynchronous action may still be running.",
});

export const ciActions = [
  HttpApiEndpoint.post("rerunWorkflow", "/api/github/actions/rerun", {
    error: actionErrors,
    payload: WorkflowRerun,
    success: acknowledged,
  })
    .annotate(OpenApi.Summary, "Rerun a GitHub Actions workflow")
    .annotate(
      OpenApi.Description,
      "Reruns all jobs or only failed jobs of a pull request or default branch run in a project repository. Requires actions: write. GitHub counts all attempts toward the limit of two reruns.",
    ),
  HttpApiEndpoint.post("applyCiLabels", "/api/runs/:runId/apply-ci-labels", {
    error: actionErrors,
    params: runParams,
    payload: attemptPayload,
    success: acknowledged,
  })
    .annotate(OpenApi.Summary, "Apply CI labels after CI passes")
    .annotate(
      OpenApi.Description,
      "For a run whose CI wait ended because CI on its head didn't finish, checks that CI on the same head has passed with every workflow run concluded, applies the wait's completion labels, and resolves the supplied failed attempt.",
    ),
] as const;

export const checkUpgrade = HttpApiEndpoint.post("checkUpgrade", "/api/upgrade/check", {
  error: upgradeErrors,
  success: UpgradeView,
})
  .annotate(OpenApi.Summary, "Check for an upgrade")
  .annotate(
    OpenApi.Description,
    "Checks the configured channel and returns the updated upgrade status without requesting installation. Skips the registry lookup when upgrades are off or unsupported. If verification fails, the server keeps the last verified release.",
  );

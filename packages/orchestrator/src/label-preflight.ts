import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/**
 * A declared label that could not be created in a managed repo. Trigger evaluation continues
 * despite the finding.
 */
export class LabelPreflightFinding extends Schema.Class<
  LabelPreflightFinding,
  Brand.Brand<"@usine/orchestrator/label-preflight/LabelPreflightFinding">
>("@usine/orchestrator/LabelPreflightFinding")({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The GitHub label name. */
  label: GitHubLabelName,
  /** The failure tag for callers to classify the error. */
  errorTag: Schema.NonEmptyString,
  /** The diagnostic text to show to the operator. */
  message: Schema.NonEmptyString,
  /** The HTTP status of GitHub's answer, for a `GitHubApiError` that GitHub answered. */
  status: Schema.optionalKey(Schema.Int),
}) {}

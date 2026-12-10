import { AccessProblem } from "@usine/github/diagnosis";
import { type Brand, Schema } from "effect";

/** A GitHub access check: when it ended, and the problems it found. */
export class GitHubAccessView extends Schema.Class<
  GitHubAccessView,
  Brand.Brand<"@usine/orchestrator/operator/github-access/view/GitHubAccessView">
>("@usine/orchestrator/GitHubAccessView")({
  /** When the check ended, as an ISO 8601 timestamp; null before the first check ends. */
  checkedAt: Schema.NullOr(Schema.String),
  /** Problems that affect every repository first, then per account, then per repository. */
  problems: Schema.Array(AccessProblem),
}) {}

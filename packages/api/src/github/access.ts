import { Notice } from "@usine/core/display";
import { AccessProblem } from "./records.ts";
import { type Brand, Schema } from "effect";

/** An access problem with the notice that explains it and links to its fix. */
export class AccessProblemEntry extends Schema.Class<
  AccessProblemEntry,
  Brand.Brand<"@usine/api/github/access/AccessProblemEntry">
>("@usine/api/AccessProblemEntry")({
  problem: AccessProblem,
  /** The problem's title, cause and fix, and the button that opens the page of the fix. */
  notice: Notice,
}) {}

/** A GitHub access check: when it ended, and the problems it found. */
export class GitHubAccessView extends Schema.Class<
  GitHubAccessView,
  Brand.Brand<"@usine/api/github/access/GitHubAccessView">
>("@usine/orchestrator/GitHubAccessView")({
  /** When the check ended, as an ISO 8601 timestamp; null before the first check ends. */
  checkedAt: Schema.NullOr(Schema.String),
  /** Problems that affect every repository first, then per account, then per repository. */
  problems: Schema.Array(AccessProblemEntry),
}) {}

import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { PluginName } from "@usine/core/plugin";
import { Option } from "effect";
import type { SourceHandlers } from "../../intake/intake.ts";
import { gitHubApproval } from "./approval.ts";
import { gitHubLabels } from "./labels.ts";

/** The name of the bundled GitHub plugin. */
export const gitHubPlugin = PluginName.make("github");

/** The handlers of the GitHub source that the intake calls, for the instance's GitHub `identity`. */
export const gitHubHandlers = (identity: GitHubIdentityKind): SourceHandlers => ({
  labels: Option.some(gitHubLabels),
  approval: Option.some(gitHubApproval(identity)),
});

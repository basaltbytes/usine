import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { PluginName, type StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import type { SourceHandlers } from "../../intake/intake.ts";
import { gitHubApproval } from "./approval.ts";
import { gitHubLabels } from "./labels.ts";
import { githubStreams } from "./streams.ts";

/** The name of the bundled GitHub plugin. */
export const gitHubPluginName = PluginName.make("github");

/** The streams that the GitHub source serves. */
export const gitHubSourceStreams: ReadonlyArray<StreamName> = githubStreams.map(({ name }) => name);

/** The handlers of the GitHub source that the intake calls, for the instance's GitHub `identity`. */
export const gitHubHandlers = (identity: GitHubIdentityKind): SourceHandlers => ({
  labels: Option.some(gitHubLabels),
  approval: Option.some(gitHubApproval(identity)),
});

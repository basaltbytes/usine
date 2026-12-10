import { StreamCatalog } from "@usine/config/stream";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import type { Source } from "@usine/core/expression";
import type { StreamName } from "@usine/core/plugin";
import type { ApprovalNotes } from "@usine/plugin/source";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Layer, Option, type Schema } from "effect";
import type { SourceHandlers } from "../intake/intake.ts";
import { gitHubApprovalNotes } from "./github/approval.ts";
import { gitHubLabels } from "./github/labels.ts";
import { githubStreams } from "./github/streams.ts";
import { scheduleStreams } from "./schedule/streams.ts";

/** The streams of the plugins that the orchestrator bundles: `github` and `schedule`. */
export const bundledStreams: ReadonlyArray<StreamDescriptor> = [
  ...githubStreams,
  ...scheduleStreams,
];

/** Provides the catalog of the bundled streams, which have distinct names. */
export const bundledStreamCatalog: Layer.Layer<StreamCatalog> = StreamCatalog.make(
  bundledStreams,
).pipe(Layer.orDie);

/**
 * Returns the `labels` handler of the bundled source that serves `stream`, or `None` for a stream
 * whose items have no labels.
 */
export const bundledLabels = (stream: StreamName): SourceHandlers["labels"] =>
  githubStreams.some(({ name }) => name === stream) ? Option.some(gitHubLabels) : Option.none();

/**
 * Returns the notes that the bundled source of `stream` adds to an approval `policy` for an item
 * `payload`, for the instance's GitHub `identity`: none for a source without an `approval` handler.
 */
export const bundledApprovalNotes =
  (identity: GitHubIdentityKind, stream: StreamName) =>
  (policy: Source, payload: Schema.Json): ApprovalNotes =>
    githubStreams.some(({ name }) => name === stream)
      ? gitHubApprovalNotes(identity, policy, payload)
      : { required: Option.none(), notes: [] };
export { gitHubDelivered } from "./github/delivered.ts";
export { gitHubPluginName } from "./github/source.ts";

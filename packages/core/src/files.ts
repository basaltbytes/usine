import { CommitSha } from "./repository.ts";
import { type Brand, Schema } from "effect";

/** The files of a pull request, between its base and its head. */
export class PullRequestFilesQuery extends Schema.TaggedClass<
  PullRequestFilesQuery,
  Brand.Brand<"@usine/core/files/PullRequestFilesQuery">
>("PullRequestFilesQuery")("PullRequestFiles", { base: CommitSha, head: CommitSha }) {}

/** The files that changed between two commits, such as the commits of one attempt. */
export class CommitRangeFilesQuery extends Schema.TaggedClass<
  CommitRangeFilesQuery,
  Brand.Brand<"@usine/core/files/CommitRangeFilesQuery">
>("CommitRangeFilesQuery")("CommitRangeFiles", { base: CommitSha, head: CommitSha }) {}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A file patch; an omitted patch can be binary or too large for GitHub. */
export const FilePatch = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, truncated: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("omitted") }),
]);
export type FilePatch = typeof FilePatch.Type;

export class ChangedFile extends Schema.Class<
  ChangedFile,
  Brand.Brand<"@usine/core/files/ChangedFile">
>("ChangedFile")({
  path: Schema.NonEmptyString,
  oldPath: Schema.NullOr(Schema.NonEmptyString),
  status: Schema.Literals(["added", "modified", "removed", "renamed"]),
  additions: Count,
  deletions: Count,
  patch: FilePatch,
  test: Schema.Boolean,
  generated: Schema.Boolean,
}) {}

/** Immutable files for the returned commit range, with GitHub's file-list limit reported. */
export class FileChanges extends Schema.Class<
  FileChanges,
  Brand.Brand<"@usine/core/files/FileChanges">
>("FileChanges")({
  base: CommitSha,
  head: CommitSha,
  files: Schema.Array(ChangedFile),
  filesTruncated: Schema.Boolean,
}) {}

/** One page of the files of a {@link FileChanges}, from an offset. */
export class FileChangesPage extends Schema.Class<
  FileChangesPage,
  Brand.Brand<"@usine/core/files/FileChangesPage">
>("FileChangesPage")({
  ...FileChanges.fields,
  /** The number of files in all pages. */
  total: Count,
  /** The offset of the next page of files, or null after the last. */
  nextOffset: Schema.NullOr(Count),
}) {}

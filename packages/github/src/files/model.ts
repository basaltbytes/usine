import { GitHubItemNumber } from "../item.ts";
import { RepositoryName } from "@usine/core/repository";
import { ChangedFile, CommitRangeFilesQuery, PullRequestFilesQuery } from "@usine/core/files";
import { type Brand, Schema } from "effect";

export {
  ChangedFile,
  CommitRangeFilesQuery,
  FileChanges,
  PullRequestFilesQuery,
} from "@usine/core/files";

export const FileChangesQuery = Schema.Union([
  PullRequestFilesQuery.pipe(Schema.encodeKeys({ _tag: "scope" })),
  CommitRangeFilesQuery.pipe(Schema.encodeKeys({ _tag: "scope" })),
]);
export type FileChangesQuery = typeof FileChangesQuery.Type;

/** The selected PR range changed before a consistent file list could be read. */
export class PullRequestFilesChangedError extends Schema.TaggedError<
  PullRequestFilesChangedError,
  Brand.Brand<"@usine/github/files/PullRequestFilesChangedError">
>("@usine/github/PullRequestFilesChangedError")("PullRequestFilesChangedError", {
  message: Schema.NonEmptyString,
}) {}

export class FileRead extends Schema.Class<FileRead, Brand.Brand<"@usine/github/files/FileRead">>(
  "FileRead",
)({
  repository: RepositoryName,
  item: GitHubItemNumber,
  selection: FileChangesQuery,
}) {}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const GitHubFile = Schema.Struct({
  filename: Schema.NonEmptyString,
  previous_filename: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.Literals([
    "added",
    "modified",
    "removed",
    "renamed",
    "copied",
    "changed",
    "unchanged",
  ]),
  additions: Count,
  deletions: Count,
  patch: Schema.optionalKey(Schema.String),
});

export const changedFile = (file: typeof GitHubFile.Type): ChangedFile => {
  const lines = file.patch?.split("\n") ?? [];
  const additions = lines.filter((line) => line.startsWith("+")).length;
  const deletions = lines.filter((line) => line.startsWith("-")).length;
  return ChangedFile.make({
    path: file.filename,
    oldPath: file.previous_filename ?? null,
    status:
      file.status === "copied" || file.status === "changed" || file.status === "unchanged"
        ? "modified"
        : file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch:
      file.patch === undefined
        ? { kind: "omitted" }
        : {
            kind: "text",
            text: file.patch,
            truncated: additions !== file.additions || deletions !== file.deletions,
          },
    test: /(?:^|\/)(?:tests?|__tests__|__snapshots__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/iu.test(
      file.filename,
    ),
    generated:
      /(?:^|\/)(?:generated|dist|vendor)(?:\/|$)|(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.(?:gen|generated|min)\.[^/]+$|\.snap$/iu.test(
        file.filename,
      ),
  });
};

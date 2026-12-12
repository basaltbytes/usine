import { blobErrors, pullRequestFilesErrors } from "./errors.ts";
import { StaleOn } from "../changes.ts";
import { PullRequestNumber } from "@usine/core/item";
import { ProjectId } from "@usine/core/project";
import { BlobSha, RepositoryName } from "@usine/core/repository";
import { CommitRangeFilesQuery, FileChangesPage, PullRequestFilesQuery } from "@usine/core/files";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api";

const offset = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

const selection = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Union([
    Schema.Struct({ ...PullRequestFilesQuery.fields, ...fields }).pipe(
      Schema.encodeKeys({ _tag: "scope" }),
    ),
    Schema.Struct({ ...CommitRangeFilesQuery.fields, ...fields }).pipe(
      Schema.encodeKeys({ _tag: "scope" }),
    ),
  ]);

/** A whole-PR or attempt file selection. */
export const FileChangesQuery = selection({});

/** A whole-PR or attempt file selection, and the offset of the first file of the page to read. */
const PagedFileChangesQuery = selection({ offset });

/** The path parameters of a read of a pull request's files. */
export const fileChangesParams = Schema.Struct({
  project: ProjectId,
  repository: RepositoryName,
  item: PullRequestNumber,
});

const selectionParameters: ReadonlyArray<QueryParameter> = [
  {
    name: "scope",
    schema: Schema.Union([PullRequestFilesQuery.fields._tag, CommitRangeFilesQuery.fields._tag]),
    required: true,
    description: "Select the whole PR or a commit range.",
  },
  {
    name: "head",
    schema: PullRequestFilesQuery.fields.head,
    required: true,
    description: "The full pushed head commit SHA.",
  },
  {
    name: "base",
    schema: CommitRangeFilesQuery.fields.base,
    required: true,
    description: "The full PR base commit SHA or attempt checkout base commit SHA.",
  },
];

interface QueryParameter {
  readonly name: string;
  readonly schema: Schema.Top;
  readonly required: boolean;
  readonly description: string;
}

const offsetParameter: QueryParameter = {
  name: "offset",
  schema: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  required: false,
  description: "The position of the first file to return, as `nextOffset` gives it. Defaults to 0.",
};

/**
 * Returns an OpenAPI transform that lists `parameters` in the query. Effect omits the parameters
 * of a union query schema.
 */
const listParameters =
  (parameters: ReadonlyArray<QueryParameter>): OpenApi.Transform["Service"] =>
  (operation) => ({
    ...operation,
    parameters: [
      ...operation.parameters,
      ...parameters.map(({ name, schema, required, description }) => ({
        name,
        in: "query",
        required,
        description,
        schema: Schema.toJsonSchemaDocument(schema).schema,
      })),
    ],
  });

/** An OpenAPI transform that lists the parameters of {@link FileChangesQuery}. */
export const describeFileChangesQuery = listParameters(selectionParameters);

export const pullRequestFilesRead = HttpApiEndpoint.get(
  "pullRequestFiles",
  "/api/projects/:project/pull-requests/:repository/:item/files",
  {
    error: pullRequestFilesErrors,
    params: fileChangesParams,
    query: PagedFileChangesQuery,
    success: FileChangesPage,
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "Read pull request or attempt changes")
  .annotate(
    OpenApi.Description,
    "Returns commit-pinned files for a whole pull request or a comparison from an attempt checkout base to its pushed head, from `offset`: the files and patches that fit 20 KB of JSON, with `total` and the `nextOffset` of the next page, which is null after the last file. A patch that alone doesn't fit the page is cut and marked truncated; read the file in the repository instead. Reports missing patches and truncated file lists. Requires read access to the repository's project.",
  )
  .annotate(OpenApi.Transform, listParameters([...selectionParameters, offsetParameter]));

export const projectBlobRead = HttpApiEndpoint.get(
  "projectBlob",
  "/api/projects/:project/:repository/blobs/:sha",
  {
    error: blobErrors,
    params: Schema.Struct({ project: ProjectId, repository: RepositoryName, sha: BlobSha }),
    success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/plain; charset=utf-8" })),
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "Read a file version by blob SHA")
  .annotate(
    OpenApi.Description,
    "Returns the text of the blob `sha` of the repository, the content of one version of a file, as a walkthrough references it. A blob never changes, so the response may be cached. Returns 400 `request.invalid` for a SHA that isn't 40 or 64 lowercase hex digits, 404 `code_host.blob_not_found` when the repository has no such blob, 413 `code_host.blob_too_large` for a blob over 8 MiB, and 415 `code_host.blob_not_text` for one that isn't UTF-8 text. When GitHub limits the request rate, returns 503 `code_host.rate_limited` with `Retry-After`. Requires read access to the repository's project.",
  );

import { BlobSha, RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** The largest blob, in bytes, that `GitHubBlobs` returns: 8 MiB. */
export const BLOB_BYTES = 8 * 1024 * 1024;

/** The error when the repository has no blob with this SHA, or the GitHub App can't read it. */
export class BlobNotFoundError extends Schema.TaggedError<
  BlobNotFoundError,
  Brand.Brand<"@usine/github/blobs/BlobNotFoundError">
>("@usine/github/BlobNotFoundError")("BlobNotFoundError", {
  repository: RepositoryName,
  sha: BlobSha,
  message: Schema.NonEmptyString,
}) {}

/** The error when a blob is larger than `BLOB_BYTES`. */
export class BlobTooLargeError extends Schema.TaggedError<
  BlobTooLargeError,
  Brand.Brand<"@usine/github/blobs/BlobTooLargeError">
>("@usine/github/BlobTooLargeError")("BlobTooLargeError", {
  repository: RepositoryName,
  sha: BlobSha,
  message: Schema.NonEmptyString,
}) {}

/** The error when a blob isn't valid UTF-8 text. */
export class BlobNotTextError extends Schema.TaggedError<
  BlobNotTextError,
  Brand.Brand<"@usine/github/blobs/BlobNotTextError">
>("@usine/github/BlobNotTextError")("BlobNotTextError", {
  repository: RepositoryName,
  sha: BlobSha,
  message: Schema.NonEmptyString,
}) {}

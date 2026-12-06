import type { FileLoader } from "@balade/viewer";
import type { ProjectId } from "@usine/core/project";
import { BlobSha, type RepositoryName } from "@usine/core/repository";
import { Schema } from "effect";
import { api } from "~/lib/api";

const decodeBlob = Schema.decodeUnknownPromise(BlobSha);

/**
 * Loads a file that a walkthrough references by blob SHA from `repository` of `project`, until
 * the viewer aborts the signal. Rejects with the API error, which the viewer reports as a file it
 * couldn't load.
 */
export const fileLoader =
  (project: ProjectId, repository: RepositoryName): FileLoader =>
  async ({ blob }, signal) => {
    const sha = await decodeBlob(blob);
    return api(
      (client) => client.projectBlob({ params: { project, repository, sha } }),
      undefined,
      signal,
    );
  };

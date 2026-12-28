import type { ImageDigest, WorkerName } from "@usine/core/worker";
import { Effect } from "effect";

/** The digest of the image that each Worker's new Attempt containers start from. */
export type ImageDigests = Effect.Effect<ReadonlyMap<WorkerName, ImageDigest>>;

/** The digests of an executor whose Workers report none. */
export const noImageDigests: ImageDigests = Effect.succeed(new Map());

/**
 * Runs the preparation of an Attempt on `worker`, and then runs `publish` if the Worker's image
 * changed meanwhile, as when the preparation pulled a tag that moved.
 */
export const publishingImageChange =
  (digests: ImageDigests, worker: WorkerName, publish: Effect.Effect<void>) =>
  <A, E, R>(preparation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(digests, (before) =>
      Effect.ensuring(
        preparation,
        Effect.flatMap(digests, (after) =>
          before.get(worker) === after.get(worker) ? Effect.void : publish,
        ),
      ),
    );

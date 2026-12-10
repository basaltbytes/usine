import type { LoopName } from "@usine/core/loop";
import { type DateTime, Effect } from "effect";
import type { RunDatabaseClient } from "../database/database.ts";
import { loopSubscriptions } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";

/**
 * Moves the Loop's `since` to `at`, as an unpause does. Keeps its trigger key, or records none
 * when the core hasn't read the Loop's trigger yet.
 */
export const resubscribe = (
  database: RunDatabaseClient,
  loop: LoopName,
  at: DateTime.Utc,
): Effect.Effect<void, EnginePersistenceError> =>
  database
    .insert(loopSubscriptions)
    .values({ loopName: loop, key: null, since: encodeDateTime(at) })
    .onConflictDoUpdate({
      target: loopSubscriptions.loopName,
      set: { since: encodeDateTime(at) },
    })
    .execute()
    .pipe(
      Effect.asVoid,
      Effect.mapError((cause) =>
        EnginePersistenceError.make({ operation: "move loop subscription to its unpause", cause }),
      ),
    );

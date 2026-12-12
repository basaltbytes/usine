import type { ChangeTarget } from "@usine/core/changes";
import type { ItemKey } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import type { RunDatabaseClient } from "../database/database.ts";
import { itemProjections } from "../database/schema.ts";

export const projectionTarget = (id: ItemKey, repository: RepositoryName | null): ChangeTarget =>
  repository === null ? { kind: "item", id } : { kind: "item", id, repository };

export const itemTarget = Effect.fn("ItemProjection.target")(function* (
  database: RunDatabaseClient,
  id: ItemKey,
) {
  yield* Effect.annotateCurrentSpan({ itemKey: id });
  const [row] = yield* database
    .select({ repository: itemProjections.repository })
    .from(itemProjections)
    .where(eq(itemProjections.itemKey, id))
    .execute();
  return projectionTarget(id, row?.repository ?? null);
});

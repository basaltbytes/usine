import { Array as Arr, Effect, Option } from "effect";
import { configurationEntities } from "./entities.ts";
import {
  type Configuration,
  ConfigurationChange,
  ConfigurationRevertBlocked,
  type ConfigurationRevision,
} from "./model.ts";

/**
 * Returns the keys of the workers in the order that `revisions` leave them. Reads only the recorded
 * positions, which only workers have: the rules or plugins of this server can differ from those
 * that a revision was saved with, so its values may not validate or chain anymore.
 */
const recordedWorkerOrder = (revisions: ReadonlyArray<ConfigurationRevision>) => {
  let order = Arr.empty<string>();
  for (const { changes } of [...revisions].sort((a, b) => a.number - b.number)) {
    const displaced = new Set(
      changes
        .filter(({ after, position }) => position !== undefined || Option.isNone(after))
        .map(({ key }) => key.key),
    );
    order = order.filter((key) => !displaced.has(key));
    // A revision records its positions in ascending order.
    for (const { key, position } of changes)
      if (position !== undefined) order.splice(position, 0, key.key);
  }
  return order;
};

/**
 * Computes changes that undo `target` while preserving unrelated changes in `current`.
 * Fails with `ConfigurationRevertBlocked` if later revisions changed a target entity.
 *
 * @param target - The revision to undo.
 * @param history - The complete revision history through the current snapshot; input order is ignored.
 * @param current - The snapshot whose surviving workers determine restored positions.
 * @returns Reverse changes to commit against `current.number`; this operation writes nothing.
 */
export const revertConfiguration = (
  target: ConfigurationRevision,
  history: ReadonlyArray<ConfigurationRevision>,
  current: Configuration,
) =>
  Effect.gen(function* () {
    const later = new Set(
      history
        .filter(({ number }) => number > target.number)
        .flatMap(({ changes }) => changes.map(({ key }) => key.key)),
    );
    const conflicts = target.changes.filter(({ key }) => later.has(key.key)).map(({ key }) => key);
    if (Arr.isArrayNonEmpty(conflicts))
      return yield* ConfigurationRevertBlocked.make({ entities: conflicts });

    const historical = recordedWorkerOrder(history.filter(({ number }) => number < target.number));
    const changed = new Set(target.changes.map(({ key }) => key.key));
    const ordered = Option.toArray(current.instance)
      .flatMap(configurationEntities)
      .flatMap(({ key }) => (key.kind === "worker" && !changed.has(key.key) ? [key.key] : []));
    for (const [index, key] of historical.entries()) {
      if (!changed.has(key)) continue;
      const next = historical.slice(index + 1).find((candidate) => ordered.includes(candidate));
      const preceding = historical
        .slice(0, index)
        .reverse()
        .find((candidate) => ordered.includes(candidate));
      const position =
        next !== undefined
          ? ordered.indexOf(next)
          : preceding !== undefined
            ? ordered.indexOf(preceding) + 1
            : ordered.length;
      ordered.splice(position, 0, key);
    }
    const positions = new Map(ordered.map((key, position) => [key, position]));
    return target.changes.map((change) => {
      const position = positions.get(change.key.key);
      const reversed = { key: change.key, before: change.after, after: change.before };
      return ConfigurationChange.make(
        position === undefined ? reversed : { ...reversed, position },
      );
    });
  });

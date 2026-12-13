import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

const isWrite = /^\s*(?:insert|update|delete)\b/i;

/** Close the crashed layer's scope before providing `reopen` on the same file. */
export const crashPoint = (filename: string) => {
  const counter = () => ({ writes: 0, crashAt: Infinity });
  let active = counter();

  const open = (restart: boolean) =>
    Effect.gen(function* () {
      const context = yield* Layer.build(SqliteClient.layer({ filename }));
      const client = Context.get(context, SqlClient.SqlClient);
      if (restart) active = counter();
      const current = active;
      const guard =
        <Args extends [string, ...unknown[]], A, E>(
          execute: (...args: Args) => Effect.Effect<A, E>,
        ) =>
        (...args: Args) =>
          Effect.suspend(() => {
            if (current.writes < current.crashAt && isWrite.test(args[0])) current.writes++;
            if (current.writes >= current.crashAt)
              return Effect.die(new Error(`SQLite crashed at write ${current.crashAt}`));
            return execute(...args);
          });

      // SQLite shares one connection across regular queries, reservations and transactions.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* client.reserve;
          Object.assign(connection, {
            execute: guard(connection.execute),
            executeRaw: guard(connection.executeRaw),
            executeValues: guard(connection.executeValues),
            executeUnprepared: guard(connection.executeUnprepared),
            executeValuesUnprepared: guard(connection.executeValuesUnprepared),
          });
        }),
      );
      return context;
    }).pipe(Layer.effectContext, Layer.fresh);

  return {
    layer: open(false),
    reopen: open(true),
    crashed: Effect.sync(() => active.writes >= active.crashAt),
    failAfterWrites: (n: number) =>
      Effect.suspend(() => {
        if (!Number.isSafeInteger(n) || n < 1)
          return Effect.die(new RangeError("Expected a positive write number"));
        if (active.writes < active.crashAt) active.crashAt = active.writes + n;
        return Effect.void;
      }),
    countWrites: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = active.writes;
        yield* effect;
        return active.writes - before;
      }),
  };
};

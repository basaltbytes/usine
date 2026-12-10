import { assert, describe, it } from "@effect/vitest";
import { Effect, Logger, Schema } from "effect";
import { logUnhandledRejections, unhandledRejectionListener } from "../src/unhandled-rejection.ts";

describe("unhandled rejections", () => {
  it.effect("are logged with their cause instead of ending the process", () =>
    Effect.gen(function* () {
      const logged: Array<Effect.Effect<void>> = [];
      const listener = unhandledRejectionListener((log) => {
        logged.push(log);
      });
      // A rejection with an Error and one with a plain value both return normally.
      listener(new Error("stray plugin promise"));
      listener("a plain reason");
      assert.strictEqual(logged.length, 2);

      const lines: Array<{ readonly level: string; readonly message: unknown }> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        lines.push({ level: logLevel, message });
      });
      for (const log of logged) yield* log.pipe(Effect.provide(Logger.layer([logger])));
      assert.deepStrictEqual(
        lines.map(({ level }) => level),
        ["Error", "Error"],
      );
      const [first] = lines;
      assert(first !== undefined && Array.isArray(first.message));
      assert.strictEqual(
        first.message[0],
        "A promise was rejected without a handler; the server keeps running",
      );
      const fields = yield* Schema.decodeUnknownEffect(Schema.Struct({ cause: Schema.String }))(
        first.message[1],
      );
      assert.match(fields.cause, /stray plugin promise/u);
    }),
  );

  it.effect("are logged while the scope that installs the listener is open", () =>
    Effect.gen(function* () {
      const before = process.listenerCount("unhandledRejection");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* logUnhandledRejections;
          assert.strictEqual(process.listenerCount("unhandledRejection"), before + 1);
        }),
      );
      assert.strictEqual(process.listenerCount("unhandledRejection"), before);
    }),
  );
});

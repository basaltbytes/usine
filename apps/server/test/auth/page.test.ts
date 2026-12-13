import { assert, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { page } from "../../src/auth/page.ts";

it.effect("rejects a form outside formPage as a defect", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      Effect.sync(() => page("Sign in", { body: '<p>Sign in</p><form method="post"></form>' })),
    );
    assert.isTrue(Exit.hasDies(result));
  }),
);

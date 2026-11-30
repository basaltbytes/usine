import { assert, describe, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { git, inProcess, recordingSink, request, withStand } from "./support.ts";

describe("checkout lifecycle", () => {
  describe("preparation", () => {
    it.live.each([
      { cache: "a new cache", existing: false },
      { cache: "a cache cloned without a fetch refspec", existing: true },
    ])("gives a checkout from $cache remote-tracking refs for its fetches", ({ existing }) =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const seed = path.join(stand.root, "seed");
            const { cache } = placeFor(request).form.layout;
            yield* git(["push", stand.origin, "main:refs/heads/feature"], seed);
            if (existing)
              yield* git(["clone", "--bare", "--filter=blob:none", stand.origin, cache]);

            yield* Effect.gen(function* () {
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              const checkout = prepared.workspace.worktree;
              yield* git(["fetch", "origin", "main"], checkout);
              assert.strictEqual(
                (yield* git(["rev-parse", "origin/main"], checkout)).trim(),
                (yield* git(["--git-dir", stand.origin, "rev-parse", "main"])).trim(),
              );
              yield* git(["fetch", "origin", "feature"], checkout);
              yield* git(["switch", "-c", "usine/feature"], checkout);
              yield* git(["branch", "--set-upstream-to=origin/feature"], checkout);
              assert.strictEqual(
                (yield* git(["rev-parse", "--abbrev-ref", "@{upstream}"], checkout)).trim(),
                "origin/feature",
              );
              yield* prepared.launch(recordingSink().sink);
            }).pipe(Effect.scoped);

            assert.deepStrictEqual(
              (yield* git(["--git-dir", cache, "config", "--get-all", "remote.origin.fetch"]))
                .trim()
                .split("\n"),
              ["+refs/heads/*:refs/remotes/origin/*"],
            );
          }),
        ),
      ),
    );
  });
});

import { assert, describe, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { git, inProcess, recordingSink, request, withStand } from "./support.ts";

describe("checkout lifecycle", () => {
  describe("preparation", () => {
    it.live.each([
      { cache: "a new cache", existing: false },
      { cache: "an existing cache with other fetch refspecs", existing: true },
    ])("gives a checkout from $cache remote-tracking refs for its fetches", ({ existing }) =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const seed = path.join(stand.root, "seed");
            const { cache } = placeFor(request).form.layout;
            yield* git(["push", stand.origin, "main:refs/heads/feature"], seed);
            if (existing) {
              yield* git(["clone", "--bare", "--filter=blob:none", stand.origin, cache]);
              for (const refspec of [
                "+refs/heads/main:refs/remotes/stale/main",
                "+refs/heads/*:refs/remotes/origin/*",
              ])
                yield* git(["--git-dir", cache, "config", "--add", "remote.origin.fetch", refspec]);
            }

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

    it.live("leaves the cache's remote-tracking refs to the checkouts' own fetches", () =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const seed = path.join(stand.root, "seed");
            const { cache } = placeFor(request).form.layout;
            yield* git(["clone", "--bare", "--filter=blob:none", stand.origin, cache]);
            const fetched = (yield* git(["rev-parse", "main"], seed)).trim();
            yield* git(["--git-dir", cache, "update-ref", "refs/remotes/origin/main", fetched]);
            yield* git(
              [
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "moved",
              ],
              seed,
            );
            yield* git(["push", stand.origin, "main"], seed);
            const moved = (yield* git(["rev-parse", "main"], seed)).trim();

            yield* Effect.gen(function* () {
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              assert.strictEqual(
                (yield* git(["rev-parse", "HEAD"], prepared.workspace.worktree)).trim(),
                moved,
              );
              assert.strictEqual(
                (yield* git(["--git-dir", cache, "rev-parse", "refs/remotes/origin/main"])).trim(),
                fetched,
              );
              yield* prepared.launch(recordingSink().sink);
            }).pipe(Effect.scoped);
          }),
        ),
      ),
    );
  });
});

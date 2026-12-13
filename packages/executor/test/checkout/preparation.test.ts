// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { SalvagePushed, SalvageRef } from "@usine/core/attempt/salvage";
import { CommitSha } from "@usine/core/repository";
import { CheckoutRequest } from "../../src/executor.ts";
import { Effect, FileSystem, Option, Path } from "effect";
import { commit, git, inProcess, recordingSink, request, withStand } from "./support.ts";

describe("checkout lifecycle", () => {
  describe("preparation", () => {
    it.live.each([
      { cache: "a new cache", existing: Option.none<ReadonlyArray<string>>() },
      { cache: "a cache cloned without a fetch refspec", existing: Option.some([]) },
      {
        cache: "an existing cache with other fetch refspecs",
        existing: Option.some([
          "+refs/heads/main:refs/remotes/stale/main",
          "+refs/heads/*:refs/remotes/origin/*",
        ]),
      },
    ])("gives a checkout from $cache remote-tracking refs for its fetches", ({ existing }) =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const seed = path.join(stand.root, "seed");
            const { cache } = placeFor(request).form.layout;
            yield* git(["push", stand.origin, "main:refs/heads/feature"], seed);
            if (Option.isSome(existing)) {
              yield* git(["clone", "--bare", "--filter=blob:none", stand.origin, cache]);
              for (const refspec of existing.value)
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
            yield* commit(seed, "moved", true);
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

    it.live("leaves no remote-tracking ref for a resumed salvage in the cache", () =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const seed = path.join(stand.root, "seed");
            const ref = SalvageRef.make("usine/salvage/local-run/0");
            yield* fs.writeFileString(path.join(seed, "progress.md"), "half done\n");
            yield* git(["add", "progress.md"], seed);
            yield* commit(seed, "wip(usine): salvage attempt local-run/0");
            const salvaged = CommitSha.make((yield* git(["rev-parse", "HEAD"], seed)).trim());
            yield* git(["push", stand.origin, `HEAD:refs/heads/${ref}`], seed);
            const resumed = CheckoutRequest.make({
              ...request,
              resume: Option.some(SalvagePushed.make({ ref, commit: salvaged })),
            });
            const { cache } = placeFor(resumed).form.layout;
            yield* git(["clone", "--bare", "--filter=blob:none", stand.origin, cache]);

            yield* Effect.gen(function* () {
              const prepared = yield* lifecycle.prepare(resumed, Effect.succeed(placeFor(resumed)));
              assert.strictEqual(
                (yield* git(["rev-parse", "HEAD"], prepared.workspace.worktree)).trim(),
                salvaged,
              );
              yield* prepared.launch(recordingSink().sink);
            }).pipe(Effect.scoped);

            const tracking = yield* git([
              "--git-dir",
              cache,
              "for-each-ref",
              `refs/remotes/origin/${ref}`,
            ]);
            assert.strictEqual(tracking, "");
          }),
        ),
      ),
    );
  });
});

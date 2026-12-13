// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { commitIdentity } from "../../src/child-environment.ts";
import { credentialEnvironment } from "../../src/credential-environment.ts";
import {
  COMMIT_AUTHOR,
  failsWithWork,
  inProcess,
  postSignedComments,
  recordingSink,
  request,
  withStand,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("environment", () => {
    it.live(
      "runs each command with only the base environment, the credential, and the commit identity",
      () =>
        withStand((stand) =>
          inProcess(stand, { parent: failsWithWork }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              yield* postSignedComments(stand);
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              yield* prepared.launch(recordingSink().sink).pipe(Effect.flip);
              const allowed = new Set([
                "PATH",
                "HOME",
                ...Object.keys(credentialEnvironment("", "x-access-token")),
                ...Object.keys(commitIdentity(COMMIT_AUTHOR)),
              ]);
              for (const { command, args, inheritsEnvironment, environment } of stand.spawned) {
                const line = [command, ...args].join(" ");
                assert.isFalse(inheritsEnvironment, `${line} gets this process's environment`);
                assert.deepStrictEqual(
                  Object.keys(environment).filter((name) => !allowed.has(name)),
                  [],
                  line,
                );
              }
              for (const step of ["clone", "worktree", "push", "comments"])
                assert(
                  stand.spawned.some(({ args }) => args.some((arg) => arg.includes(step))),
                  `${step} ran`,
                );
              assert(
                stand.spawned.some(({ command }) => command === "node"),
                "node ran",
              );
            }),
          ),
        ),
    );
  });
});

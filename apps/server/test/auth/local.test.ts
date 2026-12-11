import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Option, Redacted } from "effect";
import { assert, it } from "@effect/vitest";
import { readAdminToken, writeAdminToken } from "../../src/auth/local.ts";
import { failureMessage } from "../../src/failure-message.ts";

it.live("reads an owned admin token and rejects a different or unknown owner", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-admin-owner-" });
    const directory = InstanceDirectory.make(currentDirectory);
    yield* fs.makeDirectory(`${directory}/.usine`);
    const token = yield* writeAdminToken(directory);
    const adminToken = yield* readAdminToken(directory);
    assert.equal(Redacted.value(adminToken), Redacted.value(token));
    for (const uid of [Option.some((process.getuid?.() ?? 0) + 1), Option.none<number>()]) {
      const error = yield* readAdminToken(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          lstat: (path) => fs.lstat(path).pipe(Effect.map((info) => ({ ...info, uid }))),
        }),
        Effect.flip,
      );
      assert.equal(error.problem, "unsafe");
      const message = failureMessage(error);
      assert.include(message, `${directory}/.usine/admin-token`);
      assert.include(message, `uid ${process.getuid?.()}`);
      assert.include(message, "0600");
    }
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.scoped),
);

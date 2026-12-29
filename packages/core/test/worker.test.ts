import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { boxdSignInsReachMachine, ImageDigest } from "../src/worker.ts";

const DIGEST = `sha256:${"0a9f".repeat(16)}`;

describe("ImageDigest", () => {
  const decode = Schema.decodeUnknownEffect(ImageDigest);

  // A loose pattern would show the operator text of the container CLI, or a shortened digest, as the
  // digest of the image.
  it.effect("accepts a whole sha256 digest and nothing around it", () =>
    Effect.gen(function* () {
      const digest = yield* decode(DIGEST);
      assert.strictEqual(digest, DIGEST);
      const others = [
        `ghcr.io/acme/worker@${DIGEST}`,
        `${DIGEST} <none>`,
        DIGEST.slice(0, -1),
        `${DIGEST}0`,
      ];
      for (const other of others) {
        const error = yield* Effect.flip(decode(other));
        assert.include(error.message, "Expected a sha256 image digest");
      }
    }),
  );
});

describe("boxdSignInsReachMachine", () => {
  const Machine = Schema.Struct({
    isolated: Schema.Boolean,
    managedSignIns: Schema.Boolean,
  }).check(boxdSignInsReachMachine);
  const decode = Schema.decodeUnknownEffect(Machine);

  // A filter that accepts the refused pair saves a worker whose attempts never find a sign-in.
  it.effect("refuses managed sign-ins only on an isolated machine, and says what to change", () =>
    Effect.gen(function* () {
      for (const accepted of [
        { isolated: false, managedSignIns: true },
        { isolated: true, managedSignIns: false },
        { isolated: false, managedSignIns: false },
      ]) {
        const machine = yield* decode(accepted);
        assert.deepStrictEqual(machine, accepted);
      }
      const refused = yield* Effect.flip(decode({ isolated: true, managedSignIns: true }));
      assert.include(
        refused.message,
        "provisioner.managed_sign_ins: true requires provisioner.isolated: false because boxd isolated machines receive no sign-ins",
      );
    }),
  );
});

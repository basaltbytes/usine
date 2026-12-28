import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ImageDigest } from "../src/worker.ts";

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

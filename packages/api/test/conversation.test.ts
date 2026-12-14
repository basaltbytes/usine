import { assert, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { MessagePayload, StartConversationPayload } from "../src/conversation.ts";

const decodeStart = (sizes: readonly number[]) =>
  Schema.decodeOption(StartConversationPayload)({
    scope: { _tag: "Instance" },
    message: { body: "Review these files" },
    uploads: sizes.map((bytes, index) => ({
      name: `file-${index}.txt`,
      mediaType: "text/plain",
      data: Base64.encode(new Uint8Array(bytes)),
    })),
  });

it("accepts eight one-byte uploads on the first message and rejects a ninth", () => {
  const sizes = Array.from({ length: 8 }, () => 1);
  assert.isTrue(Option.isSome(decodeStart(sizes)));
  assert.isTrue(Option.isNone(decodeStart([...sizes, 1])));
});

it("accepts first-message uploads totaling 2 MiB after decoding and rejects one extra byte", () => {
  const mib = 1024 * 1024;
  assert.isTrue(Option.isSome(decodeStart([mib, mib])));
  assert.isTrue(Option.isNone(decodeStart([mib, mib + 1])));
});

it("rejects duplicate attachment references without refusing plain JSON messages", () => {
  const file = {
    id: "c96f9856-8992-4625-9605-b51f7649aef9",
    name: "screen.png",
    mediaType: "image/png",
    size: 2,
  };
  const decode = Schema.decodeOption(MessagePayload);
  assert.isTrue(Option.isSome(decode({ body: { text: "Look", attachments: [file] } })));
  assert.isTrue(Option.isSome(decode({ body: { text: "Look" } })));
  assert.isTrue(Option.isNone(decode({ body: { text: "Look", attachments: [file, file] } })));
});

import { assert, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { MessagePayload } from "../src/conversation.ts";

it("rejects duplicate attachment references without refusing plain JSON messages", () => {
  const file = {
    id: "c96f9856-8992-4625-9605-b51f7649aef9",
    name: "screen.png",
    mediaType: "image/png",
    size: 2,
  };
  const decode = Schema.decodeUnknownOption(MessagePayload);
  assert.isTrue(Option.isSome(decode({ body: { text: "Look", attachments: [file] } })));
  assert.isTrue(Option.isSome(decode({ body: { text: "Look" } })));
  assert.isTrue(Option.isNone(decode({ body: { text: "Look", attachments: [file, file] } })));
});

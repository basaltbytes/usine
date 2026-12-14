import { assert, it } from "@effect/vitest";
import { userMessage } from "../../src/harness/claude/sdk.ts";
import { codexInput } from "../../src/harness/codex/codec.ts";
import { piPrompt } from "../../src/harness/pi/turns.ts";
import { promptContent, taskTurn } from "../../src/harness/user-turn.ts";
import type { PromptAttachment } from "../../src/harness/contract.ts";

const message = taskTurn("Compare these.");
const files: ReadonlyArray<PromptAttachment> = [
  {
    type: "image",
    mediaType: "image/png",
    name: "shot.png",
    path: "/work/1.png",
    data: new Uint8Array([0, 255]),
  },
  {
    type: "file",
    mediaType: "application/pdf",
    name: "spec.pdf",
    path: "/work/2.pdf",
    data: new Uint8Array([1]),
  },
  {
    type: "file",
    mediaType: "text/plain",
    name: "log.txt",
    path: "/work/3.txt",
    data: new Uint8Array([2]),
  },
];

it("sends images and PDF documents as Claude blocks and names the remaining file", () => {
  assert.deepStrictEqual(userMessage(message, undefined, files).message.content, [
    { type: "text", text: "Compare these.\nAttached file log.txt: /work/3.txt" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AP8=" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AQ==" } },
  ]);
});

const text =
  "Compare these.\nAttached file spec.pdf: /work/2.pdf\nAttached file log.txt: /work/3.txt";

it("sends the image path as a Codex localImage item", () => {
  assert.deepStrictEqual(codexInput(message, files), [
    { type: "text", text, text_elements: [] },
    { type: "localImage", path: "/work/1.png" },
  ]);
});

it("supplies the encoded image as Pi prompt input", () => {
  assert.deepStrictEqual(piPrompt(message, files), [
    taskTurn(text),
    { images: [{ type: "image", mimeType: "image/png", data: "AP8=" }] },
  ]);
});

it("keeps image paths in the prompt for a text-only harness", () => {
  assert.deepStrictEqual(
    promptContent(message, files, () => false),
    [
      {
        type: "text",
        text: "Compare these.\nAttached file shot.png: /work/1.png\nAttached file spec.pdf: /work/2.pdf\nAttached file log.txt: /work/3.txt",
      },
    ],
  );
});

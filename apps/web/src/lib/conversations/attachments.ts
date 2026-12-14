import {
  type AttachmentUpload,
  type ConversationId,
  defaultFormat,
  MessageBody,
} from "@usine/core/conversation";
import { conversationApi } from "~/lib/api";

export type Draft = { readonly text: string; readonly files: ReadonlyArray<File> };

export const draftText = ({ text, files }: Draft) =>
  text.trim() === "" ? files.map(({ name }) => name).join(", ") : text;

const uploadsFor = (files: ReadonlyArray<File>): Promise<AttachmentUpload[]> =>
  Promise.all(
    files.map(async (file) => ({
      name: file.name,
      mediaType: file.type || "application/octet-stream",
      data: new Uint8Array(await file.arrayBuffer()),
    })),
  );

export const firstMessage = async (draft: Draft) => {
  const message = {
    body: MessageBody.make(draftText(draft)),
    format: defaultFormat,
    reply: { format: defaultFormat },
  };
  if (draft.files.length === 0) return { message };
  return { message, uploads: await uploadsFor(draft.files) };
};

export const messageBody = async (id: ConversationId, draft: Draft) => {
  if (draft.files.length === 0) return MessageBody.make(draft.text);
  const uploads = await uploadsFor(draft.files);
  const attachments = await Promise.all(
    uploads.map((payload) =>
      conversationApi((client) =>
        client.uploadAttachment({ params: { conversation: id }, payload }),
      ),
    ),
  );
  return MessageBody.make({ text: draft.text, attachments });
};

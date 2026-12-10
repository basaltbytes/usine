import type { MessageEntry } from "@usine/core/message";

/** One code that a plugin emits, with the schema of its data and its English templates. */
export type MessageDeclaration<Data = unknown> = MessageEntry<Data>;

export {
  checkEntry,
  coreNamespaces,
  MessageCode,
  type MessageEntry,
  MessageEntryError,
  MessageRenderError,
  MessageTemplate,
  renderMessage,
} from "@usine/core/message";

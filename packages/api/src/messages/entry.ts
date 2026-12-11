import { MessageCode, type MessageEntry, MessageTemplate } from "@usine/core/message";
import { Option, Record, type Schema } from "effect";

/** Returns the catalog entry of `code`, with a title for a code that a notice uses. */
export const entry = <Data>(
  code: string,
  data: Schema.Codec<Data, Schema.JsonObject>,
  template: string,
  title?: string,
): MessageEntry<Data> => ({
  code: MessageCode.make(code),
  data,
  template: MessageTemplate.make(template),
  title: Option.map(Option.fromUndefinedOr(title), MessageTemplate.make),
});

/** The state of a run in words, from the run state's tag in the argument `name`. */
export const runStateWords = (name: string) =>
  `{${name}, select, Pending {pending} Waiting {waiting for approval} Queued {queued} Running {running} AwaitingCi {waiting for CI} Succeeded {succeeded} HandedOff {handed off} Failed {failed} Canceled {canceled} other {{${name}}}}`;

/** The title, when the code has one, and the sentence of a code. */
export interface Texts {
  readonly title?: string;
  readonly template: string;
}

/** Returns the catalog entries of the codes of `data`, each with the texts of its code. */
export const entries = <
  const Data extends { readonly [Code in string]: Schema.Codec<unknown, Schema.JsonObject> },
>(
  data: Data,
  texts: { readonly [Code in keyof Data]: Texts },
): { readonly [Code in keyof Data]: MessageEntry<Data[Code]["Type"]> } =>
  // SAFETY: `Record.map` keeps the keys, and each entry is built from its key's schema.
  Record.map(data, (schema, code) => {
    // SAFETY: `code` is a key of `data`, which `texts` has too.
    const { title, template } = texts[code as keyof Data];
    return entry(code, schema, template, title);
  }) as { readonly [Code in keyof Data]: MessageEntry<Data[Code]["Type"]> };

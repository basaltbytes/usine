import templates from "./sentences.json" with { type: "json" };

/**
 * What the web and desktop apps say about where a conversation runs. `sentences.json` is the only
 * copy: the desktop app reads the same file at build time.
 */
export type SentenceKey = keyof typeof templates;

/** Returns the sentence `key` with each `{name}` replaced by its value. */
export const sentence = (key: SentenceKey, values: Readonly<Record<string, string>> = {}): string =>
  templates[key].replace(/\{(\w+)\}/gu, (slot, name: string) => values[name] ?? slot);

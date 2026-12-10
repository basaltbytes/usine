import { Schema } from "effect";

/**
 * The kind of a factory event that a plugin can receive. No kind exists yet, so every plugin's
 * `factoryEvents` is empty; #1638 declares the kinds.
 */
export const FactoryEventKind = Schema.Never;

export type FactoryEventKind = typeof FactoryEventKind.Type;

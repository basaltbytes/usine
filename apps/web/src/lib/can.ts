import type { Can } from "@usine/core/can";

/**
 * Returns the sentence of the first entry of `entries` that the server refused because the member
 * lacks a permission, or undefined when none is refused for that reason.
 */
export const accessRefusal = (entries: ReadonlyArray<Can>): string | undefined => {
  for (const entry of entries)
    if (!entry.allowed && entry.reason.code === "access.denied") return entry.reason.message;
  return undefined;
};

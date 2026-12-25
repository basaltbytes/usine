/** Returns the values that the text input `element` suggests, in order. */
export const suggestionsOf = (element: Element): ReadonlyArray<string> =>
  element instanceof HTMLInputElement
    ? [...(element.list?.options ?? [])].map(({ value }) => value)
    : [];

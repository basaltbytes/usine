/** A piece of an entry's detail: plain text, or an HTTPS address to show as a link. */
export type DetailPart =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Link"; readonly url: string };

const HTTPS_ADDRESS = /https:\/\/\S+/gu;
/** Punctuation that ends a sentence after an address rather than belonging to it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;

/**
 * Splits `text` into plain text and the HTTPS addresses it contains, such as the SAML single
 * sign-on link of a poll failure. Punctuation right after an address stays text.
 */
export const detailParts = (text: string): ReadonlyArray<DetailPart> => {
  const parts: Array<DetailPart> = [];
  let start = 0;
  for (const match of text.matchAll(HTTPS_ADDRESS)) {
    const url = match[0].replace(TRAILING_PUNCTUATION, "");
    const index = match.index;
    if (index > start) parts.push({ _tag: "Text", text: text.slice(start, index) });
    parts.push({ _tag: "Link", url });
    start = index + url.length;
  }
  if (start < text.length) parts.push({ _tag: "Text", text: text.slice(start) });
  return parts;
};

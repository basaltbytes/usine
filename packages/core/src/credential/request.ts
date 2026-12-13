/** The upstream's header name and the complete value, including any authentication scheme. */
export interface CredentialHeader {
  readonly name: string;
  readonly value: string;
}

/**
 * Builds a request to the resolved upstream URL without following redirects.
 * A different origin gets no credential, even if the caller supplied the same header.
 */
export const credentialRequest = (
  upstream: URL,
  request: Request,
  header: CredentialHeader,
): Request => {
  const forwarded = new Request(upstream, new Request(request, { redirect: "manual" }));
  if (upstream.origin !== "null" && new URL(request.url).origin === upstream.origin)
    forwarded.headers.set(header.name, header.value);
  else forwarded.headers.delete(header.name);
  return forwarded;
};

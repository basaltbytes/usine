import { jsonKey } from "@usine/core/json-key";

/** Sends a JSON request to `path` of `app`, as a browser on the instance's origin does. */
export const request = (
  app: { readonly handler: (request: Request) => Promise<Response> },
  path: string,
  method = "GET",
  body?: Readonly<Record<string, string>>,
  headers: Record<string, string> = {},
) => {
  const options: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...headers },
  };
  if (body !== undefined) options.body = jsonKey(body);
  return app.handler(new Request(`https://usine.example${path}`, options));
};
/** The cookies that `response` sets, as a `cookie` header sends them back. */
export const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
/** The one-time token in the fragment of a sign-in link. */
export const linkToken = (url: string) =>
  new URLSearchParams(new URL(url).hash.slice(1)).get("link") ?? "";

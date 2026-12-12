import { UsineApi } from "@usine/api";
import { WebRoutes } from "@usine/api/web";
import { Schema } from "effect";
import { HttpApiClient } from "effect/http-api";

export interface ClientConfig {
  readonly baseUrl: URL;
  readonly credential: { readonly _tag: "Cookie"; csrf: string };
  readonly webOrigins: ReadonlyArray<string>;
  readonly onUnauthorized: () => void;
}

const pageClient = Symbol("usine.client");
type ClientDocument = Document & { readonly [pageClient]?: ClientConfig };

/** Installs the client once for the lifetime of this page. */
export const installClient = (origin: string) => {
  const client: ClientConfig = {
    baseUrl: new URL(origin),
    credential: { _tag: "Cookie", csrf: "" },
    webOrigins: [globalThis.location.origin],
    onUnauthorized: () => globalThis.location.replace(WebRoutes.signIn({})),
  };
  Object.defineProperty(globalThis.document, pageClient, { value: client });
};

export const clientConfig = (): ClientConfig => {
  const page: ClientDocument = globalThis.document;
  const client = page?.[pageClient];
  if (client === undefined) throw new Error("Load /usine-client.json before using the client.");
  return client;
};

const settings = Schema.Struct({
  api: Schema.String.check(
    Schema.makeFilter(
      (value) => URL.canParse(value) && /^https?:/u.test(value) && new URL(value).origin === value,
    ),
  ),
});
export const apiUrls = () =>
  HttpApiClient.urlBuilder(UsineApi, { baseUrl: clientConfig().baseUrl.href.replace(/\/$/u, "") });
export const clientFetch: typeof fetch = (input, init) => {
  switch (clientConfig().credential._tag) {
    case "Cookie":
      return globalThis.fetch(input, { ...init, credentials: "include" });
  }
};

/** Resolves before the version check or router can make requests. */
export const loadClient = async () => {
  const path = "/usine-client.json";
  let origin: string;
  try {
    const response = await fetch(path, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(response.statusText);
    origin = Schema.decodeUnknownSync(settings)(await response.json()).api;
  } catch (cause) {
    throw new Error(`Cannot load ${path}. Check that it contains a valid API origin.`, { cause });
  }
  installClient(origin);
};

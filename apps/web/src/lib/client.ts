import { UsineApi } from "@usine/api";
import { WebRoutes } from "@usine/api/web";
import { Schema } from "effect";
import { HttpApiClient } from "effect/http-api";

export interface ClientConfig {
  readonly baseUrl: URL;
  readonly credential: { readonly _tag: "Cookie" };
  readonly webOrigins: ReadonlyArray<string>;
  readonly onUnauthorized: () => void;
}

const browserConfig = (origin: string): ClientConfig => ({
  baseUrl: new URL(origin),
  credential: { _tag: "Cookie" },
  webOrigins: [globalThis.location.origin],
  onUnauthorized: () => globalThis.location.replace(WebRoutes.signIn({})),
});

const settings = Schema.Struct({
  api: Schema.String.check(
    Schema.makeFilter(
      (value) => URL.canParse(value) && /^https?:/u.test(value) && new URL(value).origin === value,
    ),
  ),
});
let configured: ClientConfig | undefined;
export const clientConfig = () => configured ?? browserConfig(globalThis.location.origin);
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
  try {
    const response = await fetch(path, { credentials: "include", cache: "no-store" });
    if (response.ok) {
      const result = Schema.decodeUnknownOption(settings)(await response.json());
      if (result._tag === "Some") {
        configured = browserConfig(result.value.api);
        return;
      }
    }
  } catch {
    // A missing file and invalid JSON have the same remedy.
  }
  throw new Error(`Cannot load ${path}. Check that it contains a valid API origin.`);
};

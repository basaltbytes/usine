import { Effect } from "effect";
import { FetchHttpClient, type HttpClient, HttpClientRequest } from "effect/http";

/** HttpClientRequest.fromWeb omits the redirect policy. Pass it to fetch separately. */
export const executeWebRequest = (client: HttpClient.HttpClient, request: Request) =>
  client
    .execute(HttpClientRequest.fromWeb(request))
    .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: request.redirect }));

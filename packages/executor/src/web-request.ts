import { Effect } from "effect";
import { FetchHttpClient, type HttpClient, HttpClientRequest } from "effect/http";

/** Sends the JSON as text so the HTTP client sets Content-Length. */
export const postJson = (client: HttpClient.HttpClient, request: Request, body: string) =>
  client
    .execute(
      HttpClientRequest.post(request.url, { headers: request.headers }).pipe(
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    )
    .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: request.redirect }));

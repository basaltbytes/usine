import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { DateTime, Effect, Option } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { statusError, withGitHubReason } from "../src/http.ts";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const AUTHORIZE_URL =
  "https://github.com/orgs/acme/sso?authorization_request=AZSCKtL4U8yX1H3sCQIVnVgmjmon5fWxks5YrqhJ";
const SAML_REFUSAL =
  "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.";
const WITH_LINK = `GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open ${AUTHORIZE_URL} to authorize it; the link expires after one hour.`;
const WITHOUT_LINK =
  "GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token.";

const response = (status: number, headers: Record<string, string>, message = SAML_REFUSAL) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.get("https://api.github.com/repos/acme/widgets/labels"),
    new Response(jsonKey({ message }), {
      status,
      headers: { "content-type": "application/json", ...headers },
    }),
  );

describe("statusError", () => {
  it.each([
    {
      case: "the documented form",
      header: `required; url=${AUTHORIZE_URL}`,
      message: WITH_LINK,
    },
    {
      case: "a link without the required keyword",
      header: `url=${AUTHORIZE_URL}`,
      message: WITH_LINK,
    },
    {
      case: "other spacing and capitals",
      header: `Required ;  URL = ${AUTHORIZE_URL} `,
      message: WITH_LINK,
    },
    {
      case: "a quoted link",
      header: `required; url="${AUTHORIZE_URL}"`,
      message: WITH_LINK,
    },
    {
      case: "two header values, of which the first link counts",
      header: `required; url=${AUTHORIZE_URL}, required; url=https://github.com/orgs/other/sso?authorization_request=y`,
      message: WITH_LINK,
    },
    {
      case: "no link",
      header: "required",
      message: WITHOUT_LINK,
    },
    {
      case: "an empty link",
      header: "required; url=",
      message: WITHOUT_LINK,
    },
    {
      case: "a link that isn't HTTPS",
      header: "required; url=javascript:alert(1)",
      message: WITHOUT_LINK,
    },
    {
      case: "the organizations whose results GitHub left out",
      header: "partial-results; organizations=21955855,20582480",
      message: WITHOUT_LINK,
    },
  ])("explains a 403 with an X-GitHub-SSO header: $case", ({ header, message }) => {
    const error = statusError(
      "list-repository-labels",
      response(403, { "x-github-sso": header }),
      NOW,
    );
    assert.strictEqual(error._tag, "GitHubApiError");
    assert.strictEqual(error.message, message);
    if (error._tag === "GitHubApiError") assert.deepStrictEqual(error.status, Option.some(403));
  });

  it.each([
    { case: "a 403 without the header", status: 403, headers: {} },
    { case: "a 403 with a blank header", status: 403, headers: { "x-github-sso": " " } },
    {
      case: "a 404 with the header",
      status: 404,
      headers: { "x-github-sso": `required; url=${AUTHORIZE_URL}` },
    },
  ])("keeps the status alone for $case", ({ status, headers }) => {
    const error = statusError("list-repository-labels", response(status, headers), NOW);
    assert.strictEqual(error.message, `GitHub returned HTTP status ${status}`);
  });

  it("reports a rate limit even when the 403 has an X-GitHub-SSO header", () => {
    const reset = NOW / 1_000 + 600;
    const error = statusError(
      "list-repository-labels",
      response(403, {
        "x-github-sso": `required; url=${AUTHORIZE_URL}`,
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset),
      }),
      NOW,
    );
    assert.strictEqual(error._tag, "GitHubRateLimitError");
    if (error._tag === "GitHubRateLimitError")
      assert.strictEqual(DateTime.toEpochMillis(error.retryAt), reset * 1_000);
  });
});

describe("withGitHubReason", () => {
  it.effect("leaves GitHub's message out of a SAML single sign-on refusal", () =>
    Effect.gen(function* () {
      const refused = response(403, { "x-github-sso": `required; url=${AUTHORIZE_URL}` });
      const failure = statusError("mint-worker-token", refused, NOW);
      assert.strictEqual(failure._tag, "GitHubApiError");
      if (failure._tag !== "GitHubApiError") return;
      const explained = yield* withGitHubReason(failure, refused);
      assert.strictEqual(explained.message, WITH_LINK);
    }),
  );

  it.effect("appends GitHub's message to another 403", () =>
    Effect.gen(function* () {
      const refused = response(403, {}, "Resource not accessible by integration");
      const failure = statusError("mint-worker-token", refused, NOW);
      assert.strictEqual(failure._tag, "GitHubApiError");
      if (failure._tag !== "GitHubApiError") return;
      const explained = yield* withGitHubReason(failure, refused);
      assert.strictEqual(
        explained.message,
        "GitHub returned HTTP status 403: Resource not accessible by integration",
      );
    }),
  );
});

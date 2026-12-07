import { assert, it } from "vitest";
import { detailParts } from "~/lib/needs-you/links";

it("finds the SAML authorization link of a poll failure, without the punctuation after it", () => {
  const url = "https://github.com/orgs/acme/sso?authorization_request=A1b2";
  assert.deepStrictEqual(
    detailParts(
      `list-repository-labels: The acme organization requires SAML single sign-on. Open ${url} to authorize it; the link expires after one hour.`,
    ),
    [
      {
        _tag: "Text",
        text: "list-repository-labels: The acme organization requires SAML single sign-on. Open ",
      },
      { _tag: "Link", url },
      { _tag: "Text", text: " to authorize it; the link expires after one hour." },
    ],
  );
  assert.deepStrictEqual(detailParts(`See ${url}.`), [
    { _tag: "Text", text: "See " },
    { _tag: "Link", url },
    { _tag: "Text", text: "." },
  ]);
});

it("keeps text without an HTTPS address as it is", () => {
  assert.deepStrictEqual(detailParts("GitHub returned HTTP status 404 for http://example.com"), [
    { _tag: "Text", text: "GitHub returned HTTP status 404 for http://example.com" },
  ]);
});

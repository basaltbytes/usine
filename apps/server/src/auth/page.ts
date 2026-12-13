import { AppRequestUnknown } from "@usine/api/errors";
import { apiError, coreMessage } from "@usine/api/messages";
import { plainText } from "@usine/core/message";
import { logo, stylesheet } from "@usine/web/auth-page";
import { Option, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import { randomSecret } from "./crypto.ts";

export const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const validReturn = (value: string, desktop: string) => {
  if (value === desktop) return true;
  const port = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]+)\/[^?#\\\s]*$/u.exec(value)?.[1];
  return port !== undefined && Number(port) > 0 && URL.canParse(value);
};

export type FormPage = "sign-in" | "approval" | "github-app-manifest";

type Content =
  | { readonly status: 200 | 404 }
  | { readonly body: string }
  | { readonly redirect: { readonly url: string; readonly label: string } };

export const page = (sentence: string, content: Content = { status: 200 }) => {
  if ("body" in content && /<form/iu.test(content.body))
    throw new Error("Use formPage to render a form.");
  return render(sentence, content);
};

export const formPage = (name: FormPage, sentence: string, body: string) =>
  render(sentence, { body }, name === "github-app-manifest" ? "github" : "self");

const render = (sentence: string, content: Content, formAction?: "self" | "github") => {
  const destination = formAction === "github" ? "https://github.com" : "'self'";
  const nonce = Redacted.value(randomSecret());
  const text = escapeHtml(sentence);
  const target = "redirect" in content ? content.redirect : undefined;
  const url = target === undefined ? "" : escapeHtml(target.url);
  const refresh = target === undefined ? "" : `<meta http-equiv="refresh" content="0;url=${url}">`;
  const link = target === undefined ? "" : `<a href="${url}">${escapeHtml(target.label)}</a>`;
  return HttpServerResponse.text(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}<title>usine</title>
<style nonce="${nonce}">${stylesheet}</style>
</head>
<body>
<main>
<header><span aria-hidden="true">${logo}</span>usine</header>
<h1>${text}</h1>
${"body" in content ? content.body : ""}${link}
</main>
</body>
</html>`,
    {
      contentType: "text/html; charset=utf-8",
      status: "status" in content ? content.status : 200,
      headers: {
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${destination}; base-uri 'none'; frame-ancestors 'none'`,
        "cache-control": "no-store",
        "referrer-policy": formAction === "self" ? "same-origin" : "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );
};
export const expiredPage = () => page(apiError(AppRequestUnknown, {}).message, { status: 404 });
export const callbackPage = (uiUrl: Option.Option<string>, path: string, result: string) =>
  Option.match(uiUrl, {
    onSome: (origin) => HttpServerResponse.redirect(origin + path),
    onNone: () => page(plainText(coreMessage("auth.app_no_ui", { result }).message)),
  });

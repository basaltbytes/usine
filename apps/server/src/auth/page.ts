import { AppRequestUnknown } from "@usine/api/errors";
import { apiError, coreMessage } from "@usine/api/messages";
import { plainText } from "@usine/core/message";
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

type Content =
  | { readonly status: 200 | 404 }
  | { readonly body: string; readonly formAction: "self" | "github" }
  | { readonly redirect: { readonly url: string; readonly label: string } };

export const page = (sentence: string, content: Content = { status: 200 }) => {
  const formAction =
    "formAction" in content && content.formAction === "github" ? "https://github.com" : "'self'";
  const nonce = Redacted.value(randomSecret());
  const text = escapeHtml(sentence);
  const target = "redirect" in content ? content.redirect : undefined;
  const url = target === undefined ? "" : escapeHtml(target.url);
  const refresh = target === undefined ? "" : `<meta http-equiv="refresh" content="0;url=${url}">`;
  const link = target === undefined ? "" : `<a href="${url}">${escapeHtml(target.label)}</a>`;
  return HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}<title>usine</title><style nonce="${nonce}">body{font:1rem/1.6 system-ui;max-width:36rem;margin:10vh auto;padding:1rem;overflow-wrap:anywhere}h1{font-size:1.4rem}button,input{font:inherit;margin:1rem .5rem 0 0;padding:.4rem}input{display:block;width:90%}</style></head><body><main><h1>${text}</h1>${"body" in content ? content.body : ""}${link}</main></body></html>`,
    {
      contentType: "text/html; charset=utf-8",
      status: "status" in content ? content.status : 200,
      headers: {
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
        "cache-control": "no-store",
        "referrer-policy":
          "formAction" in content && content.formAction === "self" ? "same-origin" : "no-referrer",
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

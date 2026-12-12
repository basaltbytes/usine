import { AuthApi, AppRequestId, type AppRequest } from "@usine/api/auth";
import { DESKTOP_APP_RETURN } from "@usine/api/desktop";
import {
  AppRequestLimit,
  AppCodeRefused,
  AppRequestUnknown,
  AppReturnRefused,
  CrossSiteRequest,
  Unauthenticated,
} from "@usine/api/errors";
import { apiError, coreMessage } from "@usine/api/messages";
import { intersectPermissions } from "@usine/core/access";
import { plainText } from "@usine/core/message";
import { DateTime, Clock, Effect, Option, Redacted } from "effect";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { pendingSignInLimit, type SignInClient } from "./limit.ts";
import { checkExpiry } from "./tokens/tokens.ts";
import type { Authentication } from "./authentication.ts";
import type { Member, TokenHash } from "./model.ts";
import { secretOf, withSession } from "./cookies.ts";
import { randomSecret, secretHash, verifierChallenge } from "./crypto.ts";
import { escapeHtml, expiredPage, page, validReturn } from "./page.ts";

type Request = HttpServerRequest.HttpServerRequest;
type Details = typeof AppRequest.Type;
interface Pending {
  readonly client: SignInClient;
  readonly details: Details;
  readonly bootstrap: boolean;
  readonly expires: number;
}
interface Approval {
  readonly member: Member;
  readonly details: Details;
  readonly expires: number;
}
const routes = AuthApi.endpoints;
export const authorizePath = (id: AppRequestId) =>
  `${routes.authorize.path}?request=${encodeURIComponent(id)}`;
const hidden = (key: string, value: string) =>
  `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`;
const destination = (url: string) =>
  url === DESKTOP_APP_RETURN
    ? coreMessage("auth.app_desktop", {}).message
    : plainText(coreMessage("auth.app_loopback", { port: new URL(url).port || "80" }).message);

export const appSignIn = (auth: Authentication["Service"]) => {
  const signInPage = Effect.fn("AppSignIn.signInPage")(function* (
    id: AppRequestId,
    reason = coreMessage("auth.app_sign_in", {}).message,
  ) {
    const github = yield* auth.githubAvailable;
    return page(reason, {
      formAction: "self",
      body: `${github ? `<a href="${routes.github.path}?app_request=${encodeURIComponent(id)}">${escapeHtml(coreMessage("auth.app_github", {}).message)}</a>` : ""}
 <form method="post" action="${routes.authorizeSignIn.path}">${hidden("request", id)}
 <label>${escapeHtml(coreMessage("auth.app_link", {}).message)}<input name="link" autocomplete="off" required></label>
 <button>${escapeHtml(coreMessage("auth.app_continue", {}).message)}</button></form>`,
    });
  });
  const requests = new Map<AppRequestId, Pending>();
  const approvals = new Map<TokenHash, Approval>();
  const lookup = Effect.fn("AppSignIn.lookup")(function* (id: AppRequestId) {
    const now = yield* Clock.currentTimeMillis;
    const entry = requests.get(id);
    if (entry === undefined || entry.expires <= now) {
      requests.delete(id);
      yield* Effect.logWarning("App sign-in request unavailable", {
        reason: entry === undefined ? "unknown" : "expired",
      });
      return yield* apiError(AppRequestUnknown, {});
    }
    return entry;
  });
  const create = Effect.fn("AppSignIn.create")(function* (details: Details, request: Request) {
    const client = yield* auth
      .limit("app-request")
      .pipe(Effect.mapError(() => apiError(AppRequestLimit, {})));
    if (!validReturn(details.returnTo, DESKTOP_APP_RETURN))
      return yield* apiError(AppReturnRefused, {});
    const access = yield* auth.authenticate(secretOf(request)).pipe(Effect.option);
    const bootstrap = Option.exists(
      access,
      (a) =>
        (a.credential === "local" || a.credential === "bootstrap") &&
        (request.headers.authorization?.startsWith("Bearer ") === true ||
          request.headers["x-usine-csrf"] === a.csrf),
    );
    yield* checkExpiry(Option.fromUndefinedOr(details.expiresAt));
    const now = yield* Clock.currentTimeMillis;
    for (const [key, value] of requests) if (value.expires <= now) requests.delete(key);
    for (const [key, value] of approvals) if (value.expires <= now) approvals.delete(key);
    const limit = pendingSignInLimit(client, requests.values());
    if (Option.isSome(limit)) {
      yield* Effect.logWarning("Pending app sign-in limit reached", { ...limit.value, bootstrap });
      return yield* apiError(AppRequestLimit, {});
    }
    const id = AppRequestId.make(Redacted.value(randomSecret()));
    requests.set(id, { client, details, bootstrap, expires: now + 600_000 });
    yield* Effect.logInfo("Started browser sign-in for an app", { bootstrap, client });
    return { request: id };
  });
  const session = (request: Request) => auth.identify(secretOf(request)).pipe(Effect.option);
  const authorize = Effect.fn("AppSignIn.authorize")(function* (
    id: AppRequestId,
    request: Request,
  ) {
    const pending = yield* lookup(id).pipe(Effect.option);
    if (Option.isNone(pending)) return expiredPage();
    const found = yield* session(request);
    if (Option.isNone(found)) {
      yield* Effect.logInfo("App authorization needs a browser session");
      return yield* signInPage(id);
    }
    const access = found.value;
    if (Option.isNone(access.member)) {
      yield* Effect.logInfo("App authorization requires enrollment", {
        credential: access.credential,
      });
      return page(coreMessage("auth.app_setup", {}).message);
    }
    yield* Effect.annotateCurrentSpan({ memberId: access.member.value.id });
    if (Option.isSome(access.refusal)) {
      yield* Effect.logWarning("App authorization refused", { code: access.refusal.value.code });
      return page(plainText(access.refusal.value.message));
    }
    if (!Option.exists(access.token, (t) => t.kind === "session")) {
      yield* Effect.logWarning("App authorization requires a browser session", {
        credential: access.credential,
      });
      return yield* signInPage(id);
    }
    const { name, returnTo, scopes, expiresAt } = pending.value.details;
    const grants =
      scopes === undefined ? access.permissions : intersectPermissions(access.permissions, scopes);
    const expiry =
      expiresAt === undefined
        ? coreMessage("auth.app_forever", {}).message
        : Option.match(DateTime.make(expiresAt), {
            onSome: DateTime.formatIso,
            onNone: () => String(expiresAt),
          });
    const permissions = grants.map(
      ({ permission, scope }) =>
        `${permission} (${scope._tag === "Project" ? scope.project : scope._tag})`,
    );
    const details = [
      [coreMessage("auth.app_name", {}).message, name],
      [coreMessage("auth.app_account", {}).message, access.member.value.login],
      [coreMessage("auth.app_instance", {}).message, auth.origin],
      [coreMessage("auth.app_destination", {}).message, destination(returnTo)],
      [
        coreMessage("auth.app_permissions", {}).message,
        permissions.join(", ") || coreMessage("auth.app_none", {}).message,
      ],
      [coreMessage("auth.app_expiry", {}).message, expiry],
    ] as const;
    const rows = details.map(
      ([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`,
    );
    return page(coreMessage("auth.app_confirm", {}).message, {
      formAction: "self",
      body: `<dl>${rows.join("")}</dl>
 <form method="post" action="${routes.decide.path}">${hidden("request", id)}${hidden("csrf", access.csrf)}
 <button name="decision" value="approve">${escapeHtml(coreMessage("auth.app_approve", {}).message)}</button>
 <button name="decision" value="deny">${escapeHtml(coreMessage("auth.app_deny", {}).message)}</button></form>`,
    });
  });
  const signIn = Effect.fn("AppSignIn.signIn")(function* (
    id: AppRequestId,
    link: string,
    request: Request,
  ) {
    if (request.headers.origin !== auth.origin)
      return yield* apiError(CrossSiteRequest, { reason: "origin" });
    const pending = yield* lookup(id).pipe(Effect.option);
    if (Option.isNone(pending)) return expiredPage();
    const input = link.trim();
    const token = URL.canParse(input)
      ? (new URLSearchParams(new URL(input).hash.slice(1)).get("link") ?? "")
      : input;
    const result = yield* auth.consumeLink(token, Option.none()).pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* Effect.logWarning("Sign-in request refused", {
        operation: "authentication.authorizeSignIn",
        code: result.failure.code,
      });
      return yield* signInPage(id, plainText(result.failure.message));
    }
    return withSession(
      result.success,
      auth.origin,
      HttpServerResponse.redirect(authorizePath(id), { status: 303 }),
    );
  });
  const decide = Effect.fn("AppSignIn.decide")(function* (
    id: AppRequestId,
    csrf: string,
    decision: "approve" | "deny",
    request: Request,
  ) {
    if (request.headers.origin !== auth.origin)
      return yield* apiError(CrossSiteRequest, { reason: "origin" });
    const found = yield* session(request);
    if (
      Option.isNone(found) ||
      Option.isNone(found.value.member) ||
      Option.isSome(found.value.refusal) ||
      !Option.exists(found.value.token, (t) => t.kind === "session")
    )
      return yield* apiError(Unauthenticated, {});
    if (csrf !== found.value.csrf) return yield* apiError(CrossSiteRequest, { reason: "csrf" });
    const now = yield* Clock.currentTimeMillis;
    const pending = requests.get(id);
    requests.delete(id);
    if (pending === undefined || pending.expires <= now) {
      yield* Effect.logWarning("App sign-in decision refused", {
        memberId: found.value.member.value.id,
        reason: pending === undefined ? "unknown" : "expired",
      });
      return expiredPage();
    }
    const { details } = pending;
    const params = new URLSearchParams({ request: id });
    if (decision === "approve") {
      const code = Redacted.value(randomSecret());
      const grants = found.value.permissions;
      approvals.set(secretHash(code), {
        member: found.value.member.value,
        details: {
          ...details,
          scopes:
            details.scopes === undefined ? grants : intersectPermissions(grants, details.scopes),
        },
        expires: now + 60000,
      });
      params.set("code", code);
    } else params.set("error", "denied");
    yield* Effect.logInfo("App sign-in decision", {
      decision,
      memberId: found.value.member.value.id,
    });
    const result = decision === "approve" ? "auth.app_approved_return" : "auth.app_denied_return";
    return page(coreMessage(result, {}).message, {
      redirect: { url: `${details.returnTo}?${params}`, label: details.name },
    });
  });
  const exchange = Effect.fn("AppSignIn.exchange")(function* (code: string, verifier: string) {
    const now = yield* Clock.currentTimeMillis;
    const key = secretHash(code);
    const approved = approvals.get(key);
    approvals.delete(key);
    if (
      approved === undefined ||
      approved.expires <= now ||
      verifierChallenge(verifier) !== approved.details.challenge
    )
      return yield* apiError(AppCodeRefused, {});
    const issued = yield* auth.issueDevice(approved.member, approved.details);
    return { token: Redacted.value(issued.secret) };
  });
  return { create, authorize, decide, signIn, exchange, lookup };
};

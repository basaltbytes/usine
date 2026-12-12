import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

const NoData = Schema.Struct({});

/** The text of the server's browser sign-in and setup pages. */
export const appPageData = {
  "auth.app_setup": NoData,
  "auth.app_sign_in": NoData,
  "auth.app_confirm": NoData,
  "auth.app_link": NoData,
  "auth.app_github": NoData,
  "auth.app_continue": NoData,
  "auth.app_approve": NoData,
  "auth.app_deny": NoData,
  "auth.app_desktop": NoData,
  "auth.app_forever": NoData,
  "auth.app_return": NoData,
  "auth.app_created": NoData,
  "auth.app_create": NoData,
  "auth.app_signed_in": NoData,
  "auth.app_terminal": NoData,
  "auth.app_denied": NoData,
  "auth.app_loopback": Schema.Struct({ port: Schema.String }),
  "auth.app_no_ui": Schema.Struct({ result: Schema.String }),
  "auth.app_details": Schema.Struct({
    name: Schema.String,
    origin: Schema.String,
    login: Schema.String,
    returnTo: Schema.String,
    expiry: Schema.String,
  }),
  "auth.app_manifest": Schema.Struct({ name: Schema.String, origin: Schema.String }),
  "auth.app_scopes": Schema.Struct({ scopes: Schema.String }),
};

export type AppPageCode = keyof typeof appPageData;
export const appPageEntries: {
  readonly [Code in AppPageCode]: MessageEntry<(typeof appPageData)[Code]["Type"]>;
} = entries(appPageData, {
  "auth.app_setup": { template: "Finish setup before signing in to an app." },
  "auth.app_sign_in": { template: "Sign in to authorize this app." },
  "auth.app_confirm": { template: "Authorize this app?" },
  "auth.app_link": { template: "Paste the link or token from usine sign-in-link." },
  "auth.app_github": { template: "Sign in with GitHub" },
  "auth.app_continue": { template: "Sign in" },
  "auth.app_approve": { template: "Approve" },
  "auth.app_deny": { template: "Deny" },
  "auth.app_desktop": { template: "the usine desktop app on this computer" },
  "auth.app_forever": { template: "when you revoke the token" },
  "auth.app_return": { template: "Return to the app to continue." },
  "auth.app_created": { template: "The GitHub App was created." },
  "auth.app_create": { template: "Continue to GitHub" },
  "auth.app_signed_in": { template: "You are signed in." },
  "auth.app_terminal": { template: "The terminal is signed in. You can close this tab." },
  "auth.app_denied": { template: "Sign-in was denied. You can close this tab." },
  "auth.app_loopback": { template: "a program on this computer, port {port}" },
  "auth.app_no_ui": { template: "{result} This instance serves no web UI." },
  "auth.app_details": {
    template:
      "The client identifies itself as {name}. It wants to sign in as {login} on {origin}. The answer returns to {returnTo}. Access expires {expiry}.",
  },
  "auth.app_manifest": { template: "Create the GitHub App {name} for {origin}." },
  "auth.app_scopes": { template: "Permissions: {scopes}" },
});

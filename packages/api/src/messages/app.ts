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
  "auth.app_approved_return": NoData,
  "auth.app_denied_return": NoData,
  "auth.app_created": NoData,
  "auth.app_create": NoData,
  "auth.app_signed_in": NoData,
  "auth.app_terminal": NoData,
  "auth.app_denied": NoData,
  "auth.app_loopback": Schema.Struct({ port: Schema.String }),
  "auth.app_no_ui": Schema.Struct({ result: Schema.String }),
  "auth.app_name": NoData,
  "auth.app_account": NoData,
  "auth.app_instance": NoData,
  "auth.app_destination": NoData,
  "auth.app_permissions": NoData,
  "auth.app_expiry": NoData,
  "auth.app_none": NoData,
  "auth.app_manifest": Schema.Struct({ name: Schema.String, origin: Schema.String }),
};

export type AppPageCode = keyof typeof appPageData;
export const appPageEntries: {
  readonly [Code in AppPageCode]: MessageEntry<(typeof appPageData)[Code]["Type"]>;
} = entries(appPageData, {
  "auth.app_setup": { template: "Finish setup before signing in to an app." },
  "auth.app_sign_in": { template: "Sign in to authorize an app" },
  "auth.app_confirm": { template: "Authorize this app?" },
  "auth.app_link": { template: "Link or token from usine sign-in-link" },
  "auth.app_github": { template: "Sign in with GitHub" },
  "auth.app_continue": { template: "Sign in" },
  "auth.app_approve": { template: "Approve" },
  "auth.app_deny": { template: "Deny" },
  "auth.app_desktop": { template: "the usine desktop app on this computer" },
  "auth.app_forever": { template: "When you revoke the token" },
  "auth.app_approved_return": { template: "Sign-in approved. Return to the app." },
  "auth.app_denied_return": { template: "Sign-in denied. Return to the app." },
  "auth.app_created": { template: "The GitHub App was created." },
  "auth.app_create": { template: "Continue to GitHub" },
  "auth.app_signed_in": { template: "You are signed in." },
  "auth.app_terminal": { template: "The terminal is signed in. You can close this tab." },
  "auth.app_denied": { template: "Sign-in was denied. You can close this tab." },
  "auth.app_loopback": { template: "a program on this computer, port {port}" },
  "auth.app_no_ui": { template: "{result} This instance serves no web UI." },
  "auth.app_name": { template: "Name from app" },
  "auth.app_account": { template: "Sign in as" },
  "auth.app_instance": { template: "Instance" },
  "auth.app_destination": { template: "Return to" },
  "auth.app_permissions": { template: "Permissions" },
  "auth.app_expiry": { template: "Expires" },
  "auth.app_none": { template: "None" },
  "auth.app_manifest": { template: "Create the GitHub App {name} for {origin}." },
});

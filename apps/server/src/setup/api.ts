import { SetupIdentityOutcome, SetupState } from "@usine/orchestrator/operator";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { AuthenticationHttpPolicy, authenticationErrors } from "../auth/api.ts";
import { IdentityRequest, ManifestRequest, RestoreRequest } from "./model.ts";

const acknowledged = Schema.Struct({ ok: Schema.Literal(true) });
const error = authenticationErrors("Setup operation failed.");

export const SetupApi = HttpApiGroup.make("setup")
  .annotate(OpenApi.Title, "Setup")
  .add(
    HttpApiEndpoint.get("status", "/api/setup", { success: SetupState, error })
      .annotate(OpenApi.Summary, "Read setup progress")
      .annotate(
        OpenApi.Description,
        "Checks App credentials, the installation, each repository in the registry, sign-in, and registry state, and returns each access problem with its cause. Without App credentials, returns the registry repositories, whether GitHub knows each owner as a user or an organization, and whether usine can act as the account of the operator's token instead. With a personal identity, returns why usine can't use the token, or the account to sign in.",
      ),
    HttpApiEndpoint.post("identity", "/api/setup/identity", {
      payload: IdentityRequest,
      success: SetupIdentityOutcome,
      error,
    })
      .annotate(OpenApi.Summary, "Choose how usine acts on GitHub")
      .annotate(
        OpenApi.Description,
        "Saves github.identity before the runtime starts. Only the setup session of the one-time sign-in link in its browser, the local admin token, or the account of the operator's token can choose personal; any other caller gets HTTP 403 and nothing is saved. For personal, first checks that the account of the operator's token, from USINE_GITHUB_TOKEN or gh, can read and push to every registry repository; if it can't, returns AccessRefused with each repository and saves nothing. Otherwise makes the account the instance admin and the only member who can sign in, and gives the browser of the setup session a session cookie as that account. Refused with 409 while the runtime runs.",
      ),
    HttpApiEndpoint.post("manifest", "/api/setup/manifest", {
      payload: ManifestRequest,
      success: Schema.Struct({ action: Schema.String, manifest: Schema.String }),
      error,
    })
      .annotate(OpenApi.Summary, "Prepare GitHub App creation")
      .annotate(
        OpenApi.Description,
        "Returns a GitHub form action and manifest, and sets a ten-minute state cookie. POST the manifest to the returned action in the same browser.",
      ),
    HttpApiEndpoint.get("callback", "/api/setup/callback", {
      query: Schema.Struct({ state: Schema.String, code: Schema.String }),
      success: HttpApiSchema.Empty(302),
    })
      .annotate(OpenApi.Summary, "Complete GitHub App creation")
      .annotate(
        OpenApi.Description,
        "Verifies the single-use state and browser cookie, exchanges GitHub's code, and saves credentials. Redirects to setup on success or failure.",
      ),
    HttpApiEndpoint.post("restore", "/api/setup/restore", {
      payload: RestoreRequest,
      success: acknowledged,
      error,
    })
      .annotate(OpenApi.Summary, "Restore App credentials")
      .annotate(
        OpenApi.Description,
        "Saves credential JSON with mode 0600 when usable credentials are missing. Accepts legacy App ID and private key files with optional client and webhook fields.",
      ),
    HttpApiEndpoint.post("replaceApp", "/api/setup/replace-app", { success: acknowledged, error })
      .annotate(OpenApi.Summary, "Create another GitHub App")
      .annotate(
        OpenApi.Description,
        "Moves the saved App credentials aside so that setup creates a new App. Available in setup mode only. Renames .usine/github-app.json to .usine/github-app.replaced-<UTC time>.json with mode 0600 and removes the App creation marker, so the status is NoApp with replaced set to true. Refused with HTTP 409 while the runtime runs, or when USINE_GITHUB_APP_ID or USINE_GITHUB_PRIVATE_KEY is set.",
      ),
    HttpApiEndpoint.post("activate", "/api/setup/activate", { success: acknowledged, error })
      .annotate(OpenApi.Summary, "Activate the configured instance")
      .annotate(
        OpenApi.Description,
        "Starts the runtime with saved credentials. Poll the runtime endpoint before navigating while the HTTP listener restarts.",
      ),
    HttpApiEndpoint.get("runtime", "/api/setup/runtime", {
      success: Schema.Struct({ ready: Schema.Boolean }),
      error,
    })
      .annotate(OpenApi.Summary, "Check runtime readiness")
      .annotate(OpenApi.Description, "Returns true when the instance serves the active runtime."),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(AuthenticationHttpPolicy);

/** Setup accepts instance admins and the initial bootstrap session. */
export const setupPermissions = {
  status: "setup",
  identity: "setup",
  manifest: "setup",
  callback: "public",
  restore: "setup",
  replaceApp: "setup",
  activate: "setup",
  runtime: "setup",
} as const satisfies Record<keyof typeof SetupApi.endpoints, "setup" | "public">;

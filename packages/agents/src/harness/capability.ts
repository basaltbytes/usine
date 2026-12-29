import { type Brand, Schema } from "effect";

export const Capability = Schema.Literals([
  "resume-session",
  "steer",
  "interrupt",
  "usine-tools",
  "closed-tools",
  "structured-output",
  "ephemeral",
  "token-usage",
  "cost-usd",
  "plan-windows",
  "model-check",
]);
export type Capability = typeof Capability.Type;

/**
 * Where a session runs. `computer` is a member's own computer, where a harness that
 * declares it confines its own tools itself.
 */
export const Placement = Schema.Literals([
  "orchestrator",
  "local",
  "ssh",
  "container",
  "sandbox",
  "computer",
]);
export type Placement = typeof Placement.Type;

/**
 * How a session reaches its provider. `host-login` reads the harness's own login. The gateway
 * routes mean a credential that usine adds at a provider slot, by a gateway or by the
 * orchestrator host: `gateway-subscription` and `gateway-api-key` name its kind, and `gateway`
 * means the kind hasn't been reported yet. `api-key` is a key in the session's environment.
 */
export const CredentialRoute = Schema.Literals([
  "host-login",
  "gateway",
  "gateway-subscription",
  "gateway-api-key",
  "api-key",
]);
export type CredentialRoute = typeof CredentialRoute.Type;

/** How a session authenticates on a worker's machine, before the gateway reports its kind. */
export type MachineCredentialRoute = Extract<CredentialRoute, "host-login" | "gateway" | "api-key">;

/**
 * Returns whether `route` reaches a provider through a slot at which usine adds the credential,
 * on a gateway or on the orchestrator host.
 */
export const isGatewayRoute = (route: CredentialRoute): boolean =>
  route === "gateway" || route === "gateway-api-key" || route === "gateway-subscription";

const Requirement = Schema.Union([
  Capability,
  Placement,
  Schema.Literals(["credential-route", "model-provider", "registered-harness"]),
]);

export class Lacking extends Schema.Class<Lacking, Brand.Brand<"@usine/agents/harness/Lacking">>(
  "@usine/agents/Lacking",
)({ capability: Requirement, reason: Schema.NonEmptyString }) {}

/** Capabilities of a harness on a set of credential routes and placements. */
export class CapabilityProfile extends Schema.Class<
  CapabilityProfile,
  Brand.Brand<"@usine/agents/harness/CapabilityProfile">
>("@usine/agents/CapabilityProfile")(
  Schema.Struct({
    placements: Schema.NonEmptyArray(Placement),
    credentials: Schema.NonEmptyArray(CredentialRoute),
    supported: Schema.Array(Capability).check(Schema.isUnique()),
    lacking: Schema.Array(Lacking).check(
      Schema.makeFilter(
        (gaps) =>
          new Set(gaps.map(({ capability }) => capability)).size === gaps.length &&
          gaps.every(({ capability }) => Capability.literals.some((value) => value === capability)),
        { message: "Expected distinct capability absence reasons" },
      ),
    ),
  }).check(
    Schema.makeFilter(
      ({ supported, lacking }) =>
        Capability.literals.every(
          (capability) =>
            supported.includes(capability) !== lacking.some((gap) => gap.capability === capability),
        ) || "Every capability must be supported or have a reason for its absence",
    ),
  ),
) {}

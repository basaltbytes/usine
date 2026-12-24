import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import { RoleName } from "@usine/core/agent/session";
import { Array as Arr, type Brand, Effect, Option, Result, Schema } from "effect";
import { CredentialRoute, Lacking, Placement } from "./capability.ts";
import type { HarnessCatalog, HarnessDescriptor } from "./harness.ts";
import { requirements, RoleSpec } from "./role.ts";

export class AdmissionContext extends Schema.Class<
  AdmissionContext,
  Brand.Brand<"@usine/agents/harness/AdmissionContext">
>("@usine/agents/AdmissionContext")({ placement: Placement, credential: CredentialRoute }) {}

export class AdmittedBrain extends Schema.Class<
  AdmittedBrain,
  Brand.Brand<"@usine/agents/harness/AdmittedBrain">
>("@usine/agents/AdmittedBrain")({
  role: RoleSpec,
  brain: BrainSpec,
  context: AdmissionContext,
  /**
   * The billing pool that the credential route determines, or `None` when the harness reports the
   * pool at launch, as with its own login.
   */
  pool: Schema.Option(BillingPool),
  /**
   * Why the harness keeps all its own tools for a role that keeps only its `read` tools: the
   * reason that the descriptor gives for lacking `closed-tools`. `None` when the harness lists
   * the tools that the role keeps.
   */
  ownToolsKept: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
    Schema.withDecodingDefaultKey(Effect.succeedNone),
  ),
}) {}

export class BrainRefused extends Schema.TaggedError<
  BrainRefused,
  Brand.Brand<"@usine/agents/harness/BrainRefused">
>("@usine/agents/BrainRefused")("BrainRefused", {
  role: RoleName,
  harness: Harness,
  model: ModelId,
  missing: Schema.NonEmptyArray(Lacking),
  message: Schema.NonEmptyString,
}) {}

/**
 * The billing pool that `credential` determines for `descriptor`, or `None` for a route that none
 * of its pools lists: the harness reports the pool at launch.
 */
export const routePool = (
  descriptor: HarnessDescriptor,
  credential: CredentialRoute,
): Option.Option<BillingPool> =>
  Option.map(
    Arr.findFirst(descriptor.pools, ({ routes }) => routes.includes(credential)),
    ({ pool }) => pool.id,
  );

/**
 * Checks what `role` requires of `brain` at `context`, without IO or inspecting secret values.
 * `reopens` adds what reopening a saved conversation needs. A refusal lists every missing
 * capability, placement, or credential route with the reason that the role or the harness
 * descriptor gives for it, including a model whose provider the harness doesn't list, and a route
 * that can't reach the provider of the brain's model. A harness that lists no providers takes any
 * model. A harness that can't list only the `read` tools that a role keeps is admitted with all its
 * own tools, and the admission says why in `ownToolsKept`.
 */
export const admitBrain = (
  catalog: HarnessCatalog,
  role: RoleSpec,
  brain: BrainSpec,
  context: AdmissionContext,
  options: { readonly reopens: boolean } = { reopens: false },
): Result.Result<AdmittedBrain, BrainRefused> => {
  const missing: Array<Lacking> = [];
  let ownToolsKept = Option.none<string>();
  const descriptor = catalog.get(brain.harness);
  const { placement, credential } = context;
  if (Option.isNone(descriptor)) {
    missing.push(
      Lacking.make({
        capability: "registered-harness",
        reason: `No descriptor is registered for ${brain.harness}`,
      }),
    );
  } else {
    const adapter = descriptor.value;
    const choice = adapter.providerOf(brain.model);
    if (Result.isFailure(choice) && adapter.providers.length > 0)
      missing.push(Lacking.make({ capability: "model-provider", reason: choice.failure.message }));
    if (!role.placement.placements.includes(placement)) {
      // The refusal names a placement that the role runs at, which this context lacks.
      missing.push(
        Lacking.make({
          capability: role.placement.placements[0],
          reason: role.placement.reason,
        }),
      );
    }
    if (Option.isSome(role.credential) && !role.credential.value.credentials.includes(credential)) {
      missing.push(
        Lacking.make({ capability: "credential-route", reason: role.credential.value.reason }),
      );
    }
    const profiles = adapter.capabilities;
    if (!profiles.some((profile) => profile.placements.includes(placement))) {
      missing.push(Lacking.make({ capability: placement, reason: adapter.placementReason }));
    } else {
      const profile = profiles.find(
        (profile) =>
          profile.placements.includes(placement) && profile.credentials.includes(credential),
      );
      if (profile === undefined) {
        missing.push(
          Lacking.make({ capability: "credential-route", reason: adapter.credentialReason }),
        );
      } else {
        const unreachable = Option.filter(
          Result.getSuccess(choice),
          ({ provider }) => !adapter.reaches(provider, placement, credential),
        );
        if (Option.isSome(unreachable))
          missing.push(
            Lacking.make({
              capability: "credential-route",
              reason: `${adapter.label} reaches ${unreachable.value.provider.label} models only through a gateway that holds the provider's credential, and the ${credential} route has none`,
            }),
          );
        const required = requirements(role, options);
        missing.push(
          ...profile.lacking.filter((gap) => required.some((need) => need === gap.capability)),
        );
        if (role.nativeTools === "read")
          ownToolsKept = Option.map(
            Arr.findFirst(profile.lacking, ({ capability }) => capability === "closed-tools"),
            ({ reason }) => reason,
          );
      }
    }
  }
  if (Arr.isArrayNonEmpty(missing)) {
    return Result.fail(
      BrainRefused.make({
        role: role.name,
        harness: brain.harness,
        model: brain.model,
        missing,
        message: `${brain.harness} cannot run as ${role.name} at ${placement}: ${missing.map(({ capability, reason }) => `lacks ${capability} (${reason})`).join("; ")}`,
      }),
    );
  }
  return Result.succeed(
    AdmittedBrain.make({
      role,
      brain,
      context,
      pool: Option.flatMap(descriptor, (adapter) => routePool(adapter, credential)),
      ownToolsKept,
    }),
  );
};

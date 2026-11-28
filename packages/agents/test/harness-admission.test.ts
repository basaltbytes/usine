import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { RoleName } from "@usine/core/agent/session";
import { Array as Arr, Option, Result } from "effect";
import {
  admitBrain,
  AdmissionContext,
  Capability,
  CapabilityProfile,
  catalog,
  codingAgent,
  CredentialRoute,
  HarnessCatalog,
  HarnessDescriptor,
  Lacking,
  Placement,
  requirements,
  RoleCredentials,
  RolePlacements,
  RoleSpec,
} from "../src/harness/catalog.ts";

const onOrchestrator = (role: string) =>
  RolePlacements.make({
    placements: ["orchestrator"],
    reason: `The ${role} runs on the orchestrator host`,
  });

// A role that runs inside the durable journal. No adapter declares `durable-coordination`, so only
// this test declares it.
const journaled = RoleSpec.make({
  name: RoleName.make("journaled"),
  placement: onOrchestrator("journaled role"),
  credential: Option.none(),
  nativeTools: "none",
  hostTools: true,
  persistence: "journaled",
  interventions: true,
  output: "text",
});

// The supervisor (#799) has no runtime yet, so only this test declares it.
const supervisor = RoleSpec.make({
  name: RoleName.make("supervisor"),
  placement: onOrchestrator("supervisor"),
  credential: Option.some(
    RoleCredentials.make({
      credentials: ["gateway", "gateway-subscription", "gateway-api-key"],
      reason:
        "The supervisor uses a gateway credential so subscription credentials stay on the gateway",
    }),
  ),
  nativeTools: "all",
  hostTools: true,
  persistence: "saved",
  interventions: true,
  output: "text",
});

// A role with no runtime, declared here to check admission against its requirements.
const reviewer = RoleSpec.make({
  name: RoleName.make("reviewer"),
  placement: RolePlacements.make({
    placements: ["local", "container"],
    reason: "The reviewer runs beside the coding agent it checks",
  }),
  credential: Option.some(
    RoleCredentials.make({
      credentials: ["api-key", "gateway-api-key"],
      reason: "The reviewer bills the coding agent's API key",
    }),
  ),
  nativeTools: "none",
  hostTools: false,
  persistence: "ephemeral",
  interventions: false,
  output: "structured",
});

const brain = (harness: string) =>
  BrainSpec.make({
    harness: Harness.make(harness),
    model: ModelId.make("test/model"),
    effort: "high",
  });
const local = AdmissionContext.make({ placement: "local", credential: "host-login" });
const orchestrator = AdmissionContext.make({ placement: "orchestrator", credential: "host-login" });

describe("brain admission", () => {
  it("requires durable coordination, rather than a particular harness ID", () => {
    for (const id of ["claude", "codex", "pi"]) {
      const result = admitBrain(catalog, journaled, brain(id), orchestrator);
      assert(Result.isFailure(result));
      assert.strictEqual(result.failure.role, "journaled");
      assert.strictEqual(result.failure.missing[0].capability, "durable-coordination");
      assert.include(result.failure.message, "durable journal");
    }
    const template = catalog.descriptors.find(({ id }) => id === "pi");
    assert(template !== undefined);
    const declaring = HarnessDescriptor.make({
      ...template,
      id: Harness.make("journaled"),
      capabilities: Arr.map(template.capabilities, (profile) =>
        CapabilityProfile.make({
          ...profile,
          supported: [...profile.supported, "durable-coordination"],
          lacking: profile.lacking.filter(
            ({ capability }) => capability !== "durable-coordination",
          ),
        }),
      ),
    });
    const declared = HarnessCatalog.make({ descriptors: [...catalog.descriptors, declaring] });
    assert(Result.isSuccess(admitBrain(declared, journaled, brain("journaled"), orchestrator)));
  });

  it("admits coding agents on supported workers and returns adapter reasons for every remote Pi refusal", () => {
    for (const id of catalog.ids.filter((harness) => harness !== "opencode"))
      assert(Result.isSuccess(admitBrain(catalog, codingAgent, brain(id), local)));
    for (const placement of ["ssh", "container", "sandbox"] as const) {
      const context = AdmissionContext.make({ placement, credential: "api-key" });
      for (const id of ["claude", "codex"])
        assert(Result.isSuccess(admitBrain(catalog, codingAgent, brain(id), context)));
      const opencode = admitBrain(catalog, codingAgent, brain("opencode"), context);
      if (placement === "sandbox") {
        assert(Result.isFailure(opencode));
        assert.strictEqual(opencode.failure.missing[0].capability, "sandbox");
      } else assert(Result.isSuccess(opencode));
      const result = admitBrain(catalog, codingAgent, brain("pi"), context);
      assert(Result.isFailure(result));
      assert.strictEqual(result.failure.missing[0].capability, placement);
      assert.include(result.failure.message, "Pi runs its tools in the orchestrator process");
    }
  });

  it("admits OpenCode on an API key, from the attempt or the gateway, and refuses a login", () => {
    for (const credential of ["api-key", "gateway", "gateway-api-key"] as const)
      assert(
        Result.isSuccess(
          admitBrain(
            catalog,
            codingAgent,
            brain("opencode"),
            AdmissionContext.make({ placement: "local", credential }),
          ),
        ),
      );
    // A local worker gives its children only the host's login.
    for (const [placement, credential] of [
      ["ssh", "host-login"],
      ["ssh", "gateway-subscription"],
      ["local", "host-login"],
    ] as const) {
      const refused = admitBrain(
        catalog,
        codingAgent,
        brain("opencode"),
        AdmissionContext.make({ placement, credential }),
      );
      assert(Result.isFailure(refused));
      assert.strictEqual(refused.failure.missing[0].capability, "credential-route");
      assert.include(refused.failure.message, "OpenCode uses an OpenAI API key");
    }
  });

  it("admits an OpenCode Go model only on a gateway route, with the provider in the refusal", () => {
    const go = BrainSpec.make({
      harness: Harness.make("opencode"),
      model: ModelId.make("opencode-go/glm-5.3"),
      effort: "low",
    });
    const admits = (placement: Placement, credential: CredentialRoute) =>
      admitBrain(catalog, codingAgent, go, AdmissionContext.make({ placement, credential }));
    for (const credential of ["gateway", "gateway-api-key"] as const)
      assert(Result.isSuccess(admits("ssh", credential)));
    const refused = admits("ssh", "api-key");
    assert(Result.isFailure(refused));
    assert.deepStrictEqual(refused.failure.missing, [
      Lacking.make({
        capability: "credential-route",
        reason:
          "OpenCode reaches OpenCode Go models only through a gateway that holds the provider's credential, and the api-key route has none",
      }),
    ]);
    // A bare model is OpenAI's, which an attempt API key reaches.
    assert(
      Result.isSuccess(
        admitBrain(
          catalog,
          codingAgent,
          brain("opencode"),
          AdmissionContext.make({ placement: "ssh", credential: "api-key" }),
        ),
      ),
    );
  });

  it("refuses unregistered harnesses and unsupported credentials", () => {
    const unknown = admitBrain(catalog, codingAgent, brain("unknown"), local);
    assert(Result.isFailure(unknown));
    assert.strictEqual(unknown.failure.missing[0].capability, "registered-harness");
    const pi = admitBrain(
      catalog,
      codingAgent,
      brain("pi"),
      AdmissionContext.make({ placement: "local", credential: "api-key" }),
    );
    assert(Result.isFailure(pi));
    assert.strictEqual(pi.failure.missing[0].capability, "credential-route");
  });

  it("refuses a registered coding agent that lacks steering with its adapter reason", () => {
    const descriptor = catalog.descriptors[0];
    assert(descriptor !== undefined);
    const profile = descriptor.capabilities[0];
    const added = HarnessDescriptor.make({
      ...descriptor,
      id: Harness.make("no-steering"),
      capabilities: [
        CapabilityProfile.make({
          ...profile,
          supported: profile.supported.filter((value) => value !== "steer"),
          lacking: [
            ...profile.lacking,
            Lacking.make({
              capability: "steer",
              reason: "The transport cannot accept input during a turn",
            }),
          ],
        }),
      ],
    });
    const extended = HarnessCatalog.make({ descriptors: [added] });
    const result = admitBrain(extended, codingAgent, brain("no-steering"), local);
    assert(Result.isFailure(result));
    assert.strictEqual(result.failure.missing[0].capability, "steer");
    assert.include(result.failure.message, "The transport cannot accept input during a turn");
  });

  it("rejects incomplete or contradictory capability declarations", () => {
    const descriptor = catalog.descriptors[0];
    assert(descriptor !== undefined);
    const profile = descriptor.capabilities[0];
    assert(Option.isNone(CapabilityProfile.makeOption({ ...profile, supported: [] })));
    assert(
      Option.isNone(
        CapabilityProfile.makeOption({
          ...profile,
          lacking: [...profile.lacking, ...profile.lacking],
        }),
      ),
    );
    assert(
      Option.isNone(
        HarnessDescriptor.makeOption({ ...descriptor, capabilities: [profile, profile] }),
      ),
    );
    assert(
      Option.isNone(
        CapabilityProfile.makeOption({
          ...profile,
          lacking: [
            ...profile.lacking,
            Lacking.make({ capability: "steer", reason: "unsupported" }),
          ],
        }),
      ),
    );
  });

  it("admits and refuses a role declared here from its requirements", () => {
    // A short structured check that follows a coding agent on the API-key route.
    assert.deepStrictEqual(requirements(reviewer), [
      "closed-tools",
      "structured-output",
      "ephemeral",
      "token-usage",
    ]);
    const container = AdmissionContext.make({ placement: "container", credential: "api-key" });
    // Claude Code closes its own tools; Codex can't yet.
    assert(Result.isSuccess(admitBrain(catalog, reviewer, brain("claude"), container)));
    const refused = admitBrain(catalog, reviewer, brain("codex"), container);
    assert(Result.isFailure(refused));
    assert.strictEqual(refused.failure.role, "reviewer");
    assert.deepStrictEqual(
      refused.failure.missing.map(({ capability }) => capability),
      ["closed-tools"],
    );
    const claude = catalog.get(Harness.make("claude"));
    assert(Option.isSome(claude));
    const capable = HarnessDescriptor.make({
      ...claude.value,
      id: Harness.make("capable"),
    });
    const extended = HarnessCatalog.make({ descriptors: [...catalog.descriptors, capable] });
    const admitted = admitBrain(
      extended,
      reviewer,
      brain("capable"),
      AdmissionContext.make({ placement: "local", credential: "gateway-api-key" }),
    );
    assert(Result.isSuccess(admitted));
    assert.strictEqual(admitted.success.role, reviewer);
    assert.deepStrictEqual(admitted.success.pool, Option.some("apiKeys"));
    const outside = admitBrain(
      extended,
      reviewer,
      brain("capable"),
      AdmissionContext.make({ placement: "ssh", credential: "host-login" }),
    );
    assert(Result.isFailure(outside));
    assert.deepStrictEqual(outside.failure.missing, [
      Lacking.make({
        capability: "local",
        reason: "The reviewer runs beside the coding agent it checks",
      }),
      Lacking.make({
        capability: "credential-route",
        reason: "The reviewer bills the coding agent's API key",
      }),
    ]);
    assert.include(
      outside.failure.message,
      "capable cannot run as reviewer at ssh: lacks local (The reviewer runs beside the coding agent it checks); lacks credential-route (The reviewer bills the coding agent's API key)",
    );
    // The capable descriptor serves every gateway route at `local`, so only the role refuses these.
    for (const credential of ["gateway", "gateway-subscription"] as const) {
      const gateway = admitBrain(
        extended,
        reviewer,
        brain("capable"),
        AdmissionContext.make({ placement: "local", credential }),
      );
      assert(Result.isFailure(gateway), credential);
      assert.deepStrictEqual(gateway.failure.missing, [
        Lacking.make({
          capability: "credential-route",
          reason: "The reviewer bills the coding agent's API key",
        }),
      ]);
    }
  });

  it("refuses every placement and credential route outside a role's lists with the role's reason", () => {
    const claude = catalog.get(Harness.make("claude"));
    assert(Option.isSome(claude));
    // This descriptor serves every route with every capability, so only the role can refuse.
    const unbounded = HarnessDescriptor.make({
      ...claude.value,
      id: Harness.make("unbounded"),
      capabilities: [
        CapabilityProfile.make({
          placements: [...Placement.literals],
          credentials: [...CredentialRoute.literals],
          supported: [...Capability.literals],
          lacking: [],
        }),
      ],
    });
    const extended = HarnessCatalog.make({ descriptors: [...catalog.descriptors, unbounded] });
    for (const role of [codingAgent, journaled, supervisor, reviewer])
      for (const placement of Placement.literals)
        for (const credential of CredentialRoute.literals) {
          const expected = [
            ...(role.placement.placements.includes(placement)
              ? []
              : [
                  Lacking.make({
                    capability: role.placement.placements[0],
                    reason: role.placement.reason,
                  }),
                ]),
            ...Option.match(role.credential, {
              onNone: () => [],
              onSome: ({ credentials, reason }) =>
                credentials.includes(credential)
                  ? []
                  : [Lacking.make({ capability: "credential-route", reason })],
            }),
          ];
          const result = admitBrain(
            extended,
            role,
            brain("unbounded"),
            AdmissionContext.make({ placement, credential }),
          );
          const label = `${role.name} at ${placement} with ${credential}`;
          if (expected.length === 0) assert(Result.isSuccess(result), label);
          else {
            assert(Result.isFailure(result), label);
            assert.deepStrictEqual([...result.failure.missing], expected, label);
          }
        }
    const worker = admitBrain(extended, codingAgent, brain("unbounded"), orchestrator);
    assert(Result.isFailure(worker));
    assert.include(
      worker.failure.message,
      "unbounded cannot run as coding-agent at orchestrator: lacks local (The coding agent runs on a worker)",
    );
  });

  it("puts the pool that the credential route determines on the admitted brain", () => {
    const pools = (id: string, role = codingAgent, placement: Placement = "local") =>
      (
        ["host-login", "gateway", "gateway-subscription", "gateway-api-key", "api-key"] as const
      ).map((credential) => {
        const admitted = admitBrain(
          catalog,
          role,
          brain(id),
          AdmissionContext.make({ placement, credential }),
        );
        return Result.isSuccess(admitted)
          ? Option.getOrElse(admitted.success.pool, () => "launch")
          : "refused";
      });
    // `launch`: the harness reports the pool of its own login or key when the session starts.
    assert.deepStrictEqual(pools("claude"), [
      "launch",
      "launch",
      "claudePlan",
      "apiKeys",
      "launch",
    ]);
    assert.deepStrictEqual(pools("codex"), [
      "launch",
      "launch",
      "chatgptPlan",
      "apiKeys",
      "launch",
    ]);
    // Pi declares no pool for a gateway subscription, so Pi reports a subscription's pool itself.
    const onOrchestratorTools = RoleSpec.make({ ...journaled, persistence: "saved" });
    assert.deepStrictEqual(pools("pi", onOrchestratorTools, "orchestrator"), [
      "launch",
      "launch",
      "launch",
      "apiKeys",
      "refused",
    ]);
  });
});

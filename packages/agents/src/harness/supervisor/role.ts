import { AgentName } from "@usine/core/agent";
import type { BrainSpec } from "@usine/core/agent/brain";
import { RoleName } from "@usine/core/agent/session";
import { Option, Schema } from "effect";
import { admitBrain, AdmissionContext } from "../admission.ts";
import type { CredentialRoute } from "../capability.ts";
import type { HarnessCatalog } from "../harness.ts";
import { RoleCredentials, RolePlacements, RoleSpec } from "../role.ts";

/**
 * Where supervisor turns run: `host` on the orchestrator host, as local attempts run, or
 * `container` in the supervisor sandbox.
 */
export const SupervisorPlacementKind = Schema.Literals(["host", "container"]);
export type SupervisorPlacementKind = typeof SupervisorPlacementKind.Type;

/**
 * The harness's own tools that a supervisor session keeps: `read`, its read and search tools, or,
 * on a harness that can't list only those, all its tools in the read-only supervisor sandbox;
 * `all`, every tool, as an attempt's session has them.
 */
export const SupervisorTools = Schema.Literals(["read", "all"]);
export type SupervisorTools = typeof SupervisorTools.Type;

/**
 * The supervisor: observes and operates the factory for a member, through the operator tools that
 * the member's token allows, and reads the instance's source. It runs on the orchestrator, at the
 * instance's supervisor placement, with the credential that the instance already has, and keeps
 * its conversation between turns. It keeps the harness's read and search tools; a harness that
 * can't list only those keeps all its own tools, which the supervisor sandbox limits to reading.
 * On the orchestrator host, a turn keeps all the harness's tools (`supervisorWith("all")`).
 */
export const supervisor = RoleSpec.make({
  name: RoleName.make("supervisor"),
  placement: RolePlacements.make({
    placements: ["orchestrator"],
    reason: "The supervisor runs on the orchestrator host",
  }),
  credential: Option.some(
    RoleCredentials.make({
      credentials: ["host-login", "gateway", "gateway-subscription", "gateway-api-key"],
      reason:
        "The supervisor uses the credential that the instance already has, which usine adds outside its sandbox",
    }),
  ),
  nativeTools: "read",
  hostTools: true,
  persistence: "saved",
  interventions: true,
  output: "text",
});

/**
 * The agent name that supervisor sessions carry. The role runs the instance's `supervisor` brain,
 * not an agent definition.
 */
export const supervisorAgent = AgentName.make("supervisor");

/** The supervisor role of a session that keeps `tools` of the harness's own tools. */
const supervisorWith = (tools: SupervisorTools): RoleSpec =>
  tools === supervisor.nativeTools
    ? supervisor
    : RoleSpec.make({ ...supervisor, nativeTools: tools });

/**
 * Checks that `brain` can run as the supervisor on `credential` at the orchestrator, keeping
 * `tools` of the harness's own tools, without IO. Every turn after the first reopens the saved
 * session, so admission also requires `resume-session`.
 */
export const admitSupervisor = (
  catalog: HarnessCatalog,
  brain: BrainSpec,
  credential: CredentialRoute,
  tools: SupervisorTools = "read",
) =>
  admitBrain(
    catalog,
    supervisorWith(tools),
    brain,
    AdmissionContext.make({ placement: "orchestrator", credential }),
    { reopens: true },
  );

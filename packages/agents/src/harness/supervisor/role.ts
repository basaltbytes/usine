import { AgentName, SupervisorTools } from "@usine/core/agent";
import type { BrainSpec } from "@usine/core/agent/brain";
import { RoleName } from "@usine/core/agent/session";
import { Option, Schema } from "effect";
import { admitBrain, AdmissionContext } from "../admission.ts";
import type { CredentialRoute } from "../capability.ts";
import type { HarnessCatalog } from "../harness.ts";
import { RoleCredentials, RolePlacements, RoleSpec } from "../role.ts";

export { SupervisorPlacementKind, SupervisorTools } from "@usine/core/agent";

/** Where the supervisor role runs: on the instance, or on the computer of the member who posts. */
export const SupervisorRolePlacement = Schema.Literals(["orchestrator", "computer"]);
export type SupervisorRolePlacement = typeof SupervisorRolePlacement.Type;

/**
 * The supervisor: observes and operates the factory for a member, through the operator tools that
 * the member's token allows, and reads the instance's source. It runs on the orchestrator, at the
 * instance's supervisor placement, with the credential that the instance already has, or on the
 * computer of the member who posts, with the harness's own login there. It keeps its conversation
 * between turns. It keeps the harness's read and search tools; a harness that
 * can't list only those keeps all its own tools, which the supervisor sandbox limits to reading.
 * On the orchestrator host, a turn keeps all the harness's tools (`supervisorWith("all")`).
 */
export const supervisor = RoleSpec.make({
  name: RoleName.make("supervisor"),
  placement: RolePlacements.make({
    placements: ["orchestrator", "computer"],
    reason: "The supervisor runs on the orchestrator host or on a member's computer",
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
 * Checks that `brain` can run as the supervisor on `credential` at `placement`, keeping `tools` of
 * the harness's own tools, without IO. A computer accepts only the `host-login` route. Every turn after the first reopens the saved
 * session, so admission also requires `resume-session`.
 */
export const admitSupervisor = (
  catalog: HarnessCatalog,
  brain: BrainSpec,
  credential: CredentialRoute,
  tools: SupervisorTools = "read",
  placement: SupervisorRolePlacement = "orchestrator",
) =>
  admitBrain(
    catalog,
    supervisorWith(tools),
    brain,
    AdmissionContext.make({ placement, credential }),
    { reopens: true },
  );

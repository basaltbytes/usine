import type { PluginName } from "@usine/core/plugin";
import type { ToolName } from "@usine/core/tool";
import { Option } from "effect";
import type { Placement } from "./capability.ts";
import { antigravity, antigravityToolNameRule } from "./antigravity/descriptor.ts";
import { claude, claudeToolNameRule } from "./claude/descriptor.ts";
import { codex, codexToolNameRule } from "./codex/descriptor.ts";
import { HarnessCatalog, HarnessPresentation } from "./harness.ts";
import { acceptsGroup, acceptsToolName, pluginToolAlias } from "./names.ts";
import { opencode, opencodeToolNameRule } from "./opencode/descriptor.ts";
import { pi, piToolNameRule } from "./pi/descriptor.ts";

/** The registered harnesses. Importing the catalog loads no vendor SDK or platform adapter. */
export const catalog = HarnessCatalog.make({
  descriptors: [claude, codex, pi, opencode, antigravity],
});

export const acceptsPluginTool = (group: PluginName, name: ToolName) => {
  const member = pluginToolAlias(name, group, "grouped");
  return (
    acceptsGroup(group, codexToolNameRule) &&
    acceptsToolName(member, codexToolNameRule) &&
    acceptsToolName(member, claudeToolNameRule(group)) &&
    acceptsToolName(member, opencodeToolNameRule(group)) &&
    acceptsToolName(member, antigravityToolNameRule(group)) &&
    acceptsToolName(pluginToolAlias(name, group, "flat"), piToolNameRule)
  );
};

/**
 * Returns the npm packages, launcher packages, binary packages, and the image tag, in catalog
 * order, of a worker image for `placement`: the harnesses that run at that placement and install
 * packages. `npmPackages` install globally, `launcherPackages` install without their optional
 * dependencies into a prefix of their own, and `binaryPackages` install standalone executables.
 */
export const workerImageInputs = (source: HarnessCatalog, placement: Placement) => {
  const installed = source.descriptors.filter(
    ({ worker, capabilities }) =>
      worker.install.length > 0 &&
      capabilities.some(({ placements }) => placements.includes(placement)),
  );
  const packages = (method: "global" | "launcher" | "binary") =>
    installed.flatMap(({ worker }) =>
      worker.install
        .filter((entry) => entry.method === method)
        .map(({ name, version }) => `${name}@${version}`),
    );
  return {
    npmPackages: packages("global"),
    launcherPackages: packages("launcher"),
    binaryPackages: packages("binary"),
    tag: installed
      .map(({ id, worker }) => [id, ...worker.install.map(({ version }) => version)].join("-"))
      .join("-"),
  };
};

/** Metadata for operator clients, in catalog order. */
export const harnessPresentations = catalog.descriptors.map(
  ({ id, label, handoff, mark, ownToolsKept }) =>
    HarnessPresentation.make({
      id,
      label,
      handoff,
      mark,
      ownTools: Option.getOrNull(ownToolsKept),
    }),
);

export { admitBrain, AdmittedBrain, AdmissionContext, BrainRefused } from "./admission.ts";
export { gatewayCredential } from "./adapter.ts";
export { codingAgent, workerAdmissionContext, type WorkerSession } from "./launch.ts";
export {
  admitSupervisor,
  supervisor,
  supervisorAgent,
  SupervisorPlacementKind,
  SupervisorTools,
} from "./supervisor/role.ts";
export {
  CLAUDE_API_KEY_VARIABLE,
  CLAUDE_SUBSCRIPTION_VARIABLE,
  claudeHome,
  claudeSettingsFile,
} from "./claude/login.ts";
export { CODEX_API_KEY_FIELD, codexAuthFile, codexHome } from "./codex/login.ts";
export {
  HostApiKey,
  HostChatGptLogin,
  HostCredential,
  hostCredentialKind,
  type HostEnvironment,
  type HostLogin,
  HostLoginUnreadable,
  HostSubscriptionToken,
} from "./host-login/credential.ts";
export { hostCredential, hostEnvironment, hostLoginFor } from "./host-login/host-login.ts";
export { requirements, RoleCredentials, RolePlacements, RoleSpec } from "./role.ts";
export { apiKeys, HarnessPool } from "./pool.ts";
export {
  Capability,
  CapabilityProfile,
  CredentialRoute,
  Lacking,
  type MachineCredentialRoute,
  Placement,
} from "./capability.ts";

export {
  CredentialWiring,
  HarnessCredential,
  HarnessCatalog,
  HarnessDescriptor,
  HarnessPresentation,
  type MachineCredentials,
  ModelChoice,
  ResumeCommand,
  WorkerRequirements,
} from "./harness.ts";

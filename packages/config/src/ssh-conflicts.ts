import { catalog } from "@usine/agents/harness";
import { type BoxdEgressAllowlist, boxdEgressAdmits } from "@usine/core/worker";
import { Option } from "effect";
import type { SshWorker } from "./factory.ts";

/** The boxd egress entry that admits Tailscale's coordination and DERP relay servers. */
const TAILSCALE_EGRESS = "*.tailscale.com";
/** GitHub hosts that a machine behind a gateway reaches only at `git.<domain>`. */
const GITHUB_HOSTS = ["github.com", "api.github.com"];

/**
 * Returns why a boxd egress allowlist conflicts with the worker's gateway, or `undefined` if it
 * doesn't. Behind a gateway, the allowlist must admit Tailscale's coordination and DERP relay
 * servers, and must not admit a host the gateway serves: GitHub, or the API and login hosts of a
 * provider whose credential the gateway holds, which would receive the caller token.
 */
const boxdEgressConflict = (worker: SshWorker, egress: BoxdEgressAllowlist): string | undefined => {
  if (Option.isNone(worker.gateway)) return undefined;
  if (!egress.some((entry) => entry === TAILSCALE_EGRESS))
    return `SSH worker "${worker.name}" restricts provisioner.egress without ${TAILSCALE_EGRESS}, which each machine needs to join the tailnet through Tailscale's coordination and DERP relay servers`;
  const { domain, llmProviders } = worker.gateway.value;
  const served = [
    ...GITHUB_HOSTS.map((host) => ({ host, at: `git.${domain}` })),
    ...catalog.descriptors.flatMap(({ worker: requirements, providers }) =>
      Option.toArray(requirements.credential).flatMap((credential) => {
        const held = providers.filter(({ slot }) => llmProviders.includes(slot));
        return held.length === 0
          ? []
          : Array.from(
              new Set([...credential.hosts, ...held.flatMap(({ hosts }) => hosts)]),
              (host) => ({ host, at: `llm.${domain}` }),
            );
      }),
    ),
  ];
  const admitted = served.find(({ host }) => boxdEgressAdmits(egress, host));
  return admitted === undefined
    ? undefined
    : `SSH worker "${worker.name}" has provisioner.egress admitting ${admitted.host}, which the gateway serves at ${admitted.at}; remove it so attempts reach it only through the gateway`;
};

/** Returns the reason an SSH worker's machine settings conflict, or `undefined` if they don't. */
export const sshMachineConflict = (worker: SshWorker): string | undefined => {
  const provisioner = Option.getOrUndefined(worker.provisioner);
  if (Option.isSome(worker.tailnet)) {
    if (Option.isNone(worker.gateway))
      return `SSH worker "${worker.name}" sets tailnet without a gateway`;
    if (provisioner !== undefined)
      return `SSH worker "${worker.name}" sets tailnet with a provisioner; worker-level tailnet requires a long-lived destination`;
  }
  if (provisioner === undefined)
    return Option.isNone(worker.destination)
      ? `SSH worker "${worker.name}" needs a destination or a provisioner`
      : undefined;
  if (Option.isSome(worker.destination))
    return `SSH worker "${worker.name}" sets both destination and provisioner; a provisioned worker creates its machines, so remove destination`;
  if (Option.isSome(worker.port))
    return `SSH worker "${worker.name}" sets port, which a provisioned worker takes from its provider`;
  switch (provisioner.provider) {
    case "hetzner":
      return Option.isSome(worker.gateway) && Option.isNone(provisioner.network)
        ? `SSH worker "${worker.name}" has a gateway, so its provisioner needs the gateway's private network in network`
        : undefined;
    case "boxd":
      if (provisioner.managedSignIns && provisioner.isolated)
        return `SSH worker "${worker.name}" sets provisioner.managed_sign_ins: true with isolated: true; boxd isolated machines receive no sign-ins, so set provisioner.isolated: false`;
      if (Option.isSome(worker.gateway) && Option.isNone(provisioner.tailnet))
        return `SSH worker "${worker.name}" needs provisioner.tailnet to use a boxd gateway`;
      if (Option.isSome(provisioner.tailnet) && Option.isNone(worker.gateway))
        return `SSH worker "${worker.name}" sets provisioner.tailnet without a gateway`;
      if (Option.isSome(provisioner.egress)) {
        const conflict = boxdEgressConflict(worker, provisioner.egress.value);
        if (conflict !== undefined) return conflict;
      }
      // A boxd worker accepts and ignores identity_file.
      return undefined;
    case "boat":
      if (
        Option.isSome(worker.gateway) &&
        (Option.isNone(provisioner.tailnet) || Option.isNone(provisioner.snapshot))
      )
        return `SSH worker "${worker.name}" needs provisioner.tailnet and provisioner.snapshot to use a Boat gateway`;
      if (Option.isSome(provisioner.tailnet) && Option.isNone(worker.gateway))
        return `SSH worker "${worker.name}" sets provisioner.tailnet without a gateway`;
      return Option.isNone(worker.identityFile)
        ? `SSH worker "${worker.name}" has a Boat provisioner and needs identity_file, whose .pub file usine adds to each sandbox`
        : undefined;
  }
};

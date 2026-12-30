import { catalog } from "@usine/agents/harness";
import { CODEX_CLI_VERSION } from "@usine/agents/preflight";
import { jsonKey } from "@usine/core/json-key";
import { oneShotHandle } from "../handles.ts";
import type { FakeImageState } from "./fake-images.ts";

/** The harnesses on the fake machine and their logins. */
export interface FakeHarnessState {
  claudeLoggedIn: boolean;
  /** Whether Antigravity's token file has a sign-in that `agy login --status` accepts. */
  antigravityLoggedIn: boolean;
  /** What `codex --version` prints on the machine; without it, the SSH connection drops. */
  codexVersion: string | undefined;
}

export const fakeHarnessState = (): FakeHarnessState => ({
  claudeLoggedIn: true,
  antigravityLoggedIn: true,
  codexVersion: `codex-cli ${CODEX_CLI_VERSION}`,
});

/** Returns the release of `harness` that the harness catalog installs on Workers. */
const releaseOf = (harness: string) =>
  catalog.descriptors.find(({ id }) => id === harness)?.worker.versions[0];

/** Answers the version or login check of a harness, or returns `undefined` for another `line`. */
export const respondToHarnessCheck = (
  state: FakeHarnessState & Pick<FakeImageState, "claudeVersion">,
  line: string,
  stdinEnvironment: Readonly<Record<string, string>>,
) => {
  if (line === "exec 'claude' '--version'")
    return oneShotHandle(state.claudeVersion ?? "", state.claudeVersion === undefined ? 127 : 0);
  if (line === "exec 'claude' 'auth' 'status' '--json'")
    return oneShotHandle(
      jsonKey({
        loggedIn: state.claudeLoggedIn,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
      }),
      0,
    );
  if (line === "exec 'agy' '--version'")
    return oneShotHandle(`agy ${releaseOf("antigravity")}\n`, 0);
  // Without file storage, `agy` looks in a desktop keyring, which the machine doesn't have.
  if (line === "exec 'agy' 'login' '--status'")
    return oneShotHandle(
      "",
      state.antigravityLoggedIn && stdinEnvironment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1"
        ? 0
        : 1,
    );
  if (line.includes('opencode "$@"') && line.endsWith("'--version'"))
    return oneShotHandle(`opencode v${releaseOf("opencode")}\n`, 0);
  if (
    line ===
    "exec 'codex' '-c' 'features.multi_agent=false' '-c' 'features.plugins=false' '-c' 'features.remote_plugin=false' '-c' 'features.apps=false' '-c' 'check_for_update_on_startup=false' '-c' 'analytics.enabled=false' '--version'"
  )
    return oneShotHandle(state.codexVersion ?? "", state.codexVersion === undefined ? 255 : 0);
  return undefined;
};

import type { GatewaySlot } from "@usine/core/agent/provider";
import { Config, Effect, Option } from "effect";
import { claudeHostLogin } from "../claude/login.ts";
import { codexHostLogin } from "../codex/login.ts";
import type { HostEnvironment, HostLogin } from "./credential.ts";

const hostLogins: ReadonlyArray<HostLogin> = [claudeHostLogin, codexHostLogin];

/** Returns the host login that holds a credential for `slot`, or `None` when no harness keeps one. */
export const hostLoginFor = (slot: GatewaySlot): Option.Option<HostLogin> =>
  Option.fromUndefinedOr(hostLogins.find(({ provider }) => provider.slot === slot));

/** The orchestrator's `HOME`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`. */
export const hostEnvironment: Effect.Effect<HostEnvironment, Config.ConfigError> = Config.all({
  HOME: Config.String("HOME"),
  CLAUDE_CONFIG_DIR: Config.option(Config.String("CLAUDE_CONFIG_DIR")),
  CODEX_HOME: Config.option(Config.String("CODEX_HOME")),
}).pipe(
  Effect.map(({ HOME, CLAUDE_CONFIG_DIR, CODEX_HOME }) => ({
    HOME,
    CLAUDE_CONFIG_DIR: Option.getOrUndefined(CLAUDE_CONFIG_DIR),
    CODEX_HOME: Option.getOrUndefined(CODEX_HOME),
  })),
);

/**
 * Reads the credential that the host's harness login holds for `slot` in `environment`, at each
 * call, so that a login connected or removed since the last call applies. Returns `None` for a
 * slot that no harness keeps a login for.
 */
export const hostCredential = Effect.fn("HostLogin.credential")(function* (
  environment: HostEnvironment,
  slot: GatewaySlot,
) {
  yield* Effect.annotateCurrentSpan({ slot });
  const login = hostLoginFor(slot);
  if (Option.isNone(login)) return Option.none();
  return yield* login.value.read(login.value.file(environment));
});

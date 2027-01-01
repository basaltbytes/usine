import { type Brand, Effect, Schema, SchemaTransformation } from "effect";
import { TargetWorkers } from "../worker.ts";
import {
  effortOptions,
  Harness,
  ModelId,
  optionsField,
  StoredBrain,
  storedOptions,
} from "./brain.ts";
import { BrandMark } from "./mark.ts";

/** The kebab-case name of an Agent, taken from its filename. */
export const AgentName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, {
    message: "Expected a kebab-case agent name",
  }),
).pipe(Schema.brand("AgentName"));

export type AgentName = typeof AgentName.Type;

/**
 * Returns the signature line that ends every GitHub comment, issue, pull request, or review the
 * Agent writes. Harvesting uses it to separate Agents that post as the same bot login.
 */
export const githubSignature = (agent: AgentName): string => `— usine agent: ${agent}`;

const ANY_SIGNATURE = /— usine agent: [a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** Returns whether `body` ends with the signature of any Agent, ignoring trailing whitespace. */
export const hasAgentSignature = (body: string): boolean => ANY_SIGNATURE.test(body.trimEnd());

/** The Agent's standing Markdown instructions. */
export const AgentPersona = Schema.String.check(
  Schema.isPattern(/\S/u, { message: "Expected a non-blank agent persona" }),
).pipe(Schema.brand("AgentPersona"));
export type AgentPersona = typeof AgentPersona.Type;

/** The model and options of an Agent's decision sessions, which run on the Agent's own harness. */
export class DecisionBrain extends Schema.Class<
  DecisionBrain,
  Brand.Brand<"@usine/core/agent/agent/DecisionBrain">
>("DecisionBrain")({
  /** The model identifier passed to the Agent's harness. */
  model: ModelId,
  /** The options requested for the model. */
  options: optionsField,
}) {}

/**
 * A decision brain in a stored record. Reads the `effort` of an earlier version too; writes
 * `options`.
 */
const StoredDecisionBrain = Schema.Union([
  Schema.Struct({ model: ModelId, ...storedOptions.current }),
  Schema.Struct({ model: ModelId, ...storedOptions.earlier }),
]).pipe(
  Schema.decodeTo(
    Schema.toType(DecisionBrain),
    SchemaTransformation.transform({
      decode: (stored) =>
        DecisionBrain.make({
          model: stored.model,
          options: stored.effort === undefined ? stored.options : effortOptions(stored.effort),
        }),
      encode: ({ model, options }) => ({ model, options }),
    }),
  ),
);

/**
 * A named definition of standing instructions and the brain settings for its child sessions, as runs
 * store it.
 */
export class Agent extends Schema.Class<Agent, Brand.Brand<"@usine/core/agent/agent/Agent">>(
  "Agent",
)({
  /** The agent's identity in the roster. */
  name: AgentName,
  /** The harness, model, and options of the Agent's child sessions. */
  brain: StoredBrain,
  /** The brain of the Agent's decision sessions, or `None` if the Agent has none. */
  decision: Schema.OptionFromOptionalKey(StoredDecisionBrain).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The configured workers this Agent targets, or `None` when any worker is eligible. */
  workers: Schema.OptionFromOptionalKey(TargetWorkers).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The standing Markdown instructions included with its tasks. */
  persona: AgentPersona,
}) {}

/** Whether two Agent definitions are equal, persona and brains included. */
export const sameAgent = Schema.toEquivalence(Agent);

/** The terminal command for a saved harness session. */
export class ResumeCommand extends Schema.Class<
  ResumeCommand,
  Brand.Brand<"@usine/core/agent/agent/ResumeCommand">
>("@usine/agents/ResumeCommand")({
  command: Schema.NonEmptyString,
  homeVariable: Schema.NullOr(Schema.NonEmptyString),
  /** Whether the command is usable for a session authenticated by the gateway. */
  gateway: Schema.Boolean,
}) {}

const presentationFields = {
  id: Harness,
  label: Schema.NonEmptyString,
  handoff: Schema.NullOr(ResumeCommand),
  /** The harness's mark, which clients show before its label; null for a harness without one. */
  mark: Schema.NullOr(BrandMark).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
};

/** The harness metadata served to operator clients. */
export class HarnessPresentation extends Schema.Class<
  HarnessPresentation,
  Brand.Brand<"@usine/core/agent/agent/HarnessPresentation">
>("@usine/agents/HarnessPresentation")({
  ...presentationFields,
  /**
   * Why the harness keeps all its own tools when a role limits them, so that only the role's
   * sandbox limits what they reach; null when the harness lists the tools that a role keeps.
   */
  ownTools: Schema.NullOr(Schema.NonEmptyString),
}) {}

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

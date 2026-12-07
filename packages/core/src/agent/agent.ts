import { type Brand, Effect, Schema } from "effect";
import { BrainSpec, Effort, ModelId } from "./brain.ts";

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

/** The model and effort of an Agent's decision sessions, which run on the Agent's own harness. */
export class DecisionBrain extends Schema.Class<
  DecisionBrain,
  Brand.Brand<"@usine/core/agent/agent/DecisionBrain">
>("DecisionBrain")({
  /** The model identifier passed to the Agent's harness. */
  model: ModelId,
  /** The reasoning effort requested for the model. */
  effort: Effort,
}) {}

/** A named definition of standing instructions and the brain settings for its child sessions. */
export class Agent extends Schema.Class<Agent, Brand.Brand<"@usine/core/agent/agent/Agent">>(
  "Agent",
)({
  /** The agent's identity in the roster. */
  name: AgentName,
  /** The harness, model, and effort of the Agent's child sessions. */
  brain: BrainSpec,
  /** The brain of the Agent's decision sessions, or `None` if the Agent has none. */
  decision: Schema.OptionFromOptionalKey(DecisionBrain).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The standing Markdown instructions included with its tasks. */
  persona: AgentPersona,
}) {}

/** Whether two Agent definitions are equal, persona and brains included. */
export const sameAgent = Schema.toEquivalence(Agent);

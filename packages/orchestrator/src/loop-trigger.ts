/**
 * The parts of trigger routing that need no engine: whether a Loop's trigger matches an Item's
 * payload, and the task text of the run that it starts.
 */
export {
  evaluateTrigger,
  evaluateTriggerOnEach,
  type TriggerVerdict,
} from "./plugins/intake/evaluation.ts";
export { withGeneratedInstructions } from "./trigger-submission.ts";

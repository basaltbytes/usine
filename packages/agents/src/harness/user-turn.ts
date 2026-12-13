import type { OperatorMessage, Steer } from "@usine/core/attempt/channel";
import { Schema } from "effect";
import type { InterruptedTool } from "../runtime.ts";

const UserTurnText = Schema.String.pipe(Schema.brand("UserTurnText"));
export type UserTurnText = typeof UserTurnText.Type;

/** The rendered task supplied by the role that opens the session. */
export const taskTurn = (task: string): UserTurnText => UserTurnText.make(task);

export const operatorTurn = (message: OperatorMessage | Steer): UserTurnText =>
  UserTurnText.make(message.message);

/** The instruction used whenever interrupted work needs another turn. */
const CONTINUATION_MESSAGE =
  "usine resumed this saved conversation after an interruption. Check the checkout and the results of any commands or tool calls you started before repeating work. Continue the task and return your final report. If the task is complete, return the final report again.";

export const CONTINUATION_TURN: UserTurnText = UserTurnText.make(CONTINUATION_MESSAGE);

/** The result text belongs to the tool. Only its disposition goes in the continuation. */
export const recoveredToolNote = (tool: InterruptedTool, applied: boolean): UserTurnText =>
  UserTurnText.make(
    applied
      ? `The ${tool.tool} call was applied.`
      : `The ${tool.tool} call failed or was interrupted. Check whether it applied before retrying.`,
  );

export const joinTurns = (turns: ReadonlyArray<UserTurnText>): UserTurnText =>
  UserTurnText.make(turns.join("\n"));

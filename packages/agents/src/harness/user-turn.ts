import type { OperatorMessage, Steer } from "@usine/core/attempt/channel";
import { Schema } from "effect";
import type { PromptAttachment, PromptContent } from "./contract.ts";
import type { ChildHost } from "../child-host/child-host.ts";
import type { InterruptedTool } from "../runtime.ts";

const UserTurnText = Schema.String.pipe(Schema.brand("UserTurnText"));
export type UserTurnText = typeof UserTurnText.Type;

/** Keeps native input parts and names every other attachment in the text sent to the harness. */
export const promptContent = (
  message: UserTurnText,
  files: ReadonlyArray<PromptAttachment>,
  native: (file: PromptAttachment) => boolean,
): readonly [Extract<PromptContent, { type: "text" }>, ...PromptAttachment[]] => {
  const parts: PromptAttachment[] = [];
  const lines: string[] = [message];
  for (const file of files) {
    if (native(file)) parts.push(file);
    else lines.push(`Attached file ${file.name.replaceAll(/\s/gu, " ")}: ${file.path}`);
  }
  return [{ type: "text", text: lines.join("\n") }, ...parts];
};

/** The rendered task supplied by the role that opens the session. */
export const taskTurn = (task: string): UserTurnText => UserTurnText.make(task);

export const operatorTurn = (message: OperatorMessage | Steer): UserTurnText =>
  UserTurnText.make(message.message);

/** The instruction used whenever interrupted work needs another turn. */
const CONTINUATION_MESSAGE =
  "usine resumed this saved conversation after an interruption. Check the checkout and the results of any commands or tool calls you started before repeating work. Continue the task and return your final report. If the task is complete, return the final report again.";

export const CONTINUATION_TURN: UserTurnText = UserTurnText.make(CONTINUATION_MESSAGE);

/**
 * What an agent lost when a server restart stopped its harness process. A container's `/tmp` goes
 * with the container; any other host keeps its own.
 */
export const serverRestartTurn = (host: ChildHost): UserTurnText =>
  UserTurnText.make(
    host._tag !== "LocalProcess" && host.container !== undefined
      ? "The server restarted. Your background commands stopped and `/tmp` is empty."
      : "The server restarted. Your background commands stopped.",
  );

/** The result text belongs to the tool. Only its disposition goes in the continuation. */
export const recoveredToolNote = (tool: InterruptedTool, applied: boolean): UserTurnText =>
  UserTurnText.make(
    applied
      ? `The ${tool.tool} call was applied.`
      : `The ${tool.tool} call failed or was interrupted. Check whether it applied before retrying.`,
  );

export const joinTurns = (turns: ReadonlyArray<UserTurnText>): UserTurnText =>
  UserTurnText.make(turns.join("\n"));

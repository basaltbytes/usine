import type { OperationAction } from "@usine/core/display";
import type { Message } from "@usine/core/message";
import { operationsUnavailable } from "~/lib/display/strings";

/** What a click on an `OperationAction` sends: its fields exactly as the block gives them. */
export type OperationCall = Pick<OperationAction, "operation" | "parameters" | "repository">;

/** Calls an operation and resolves with its outcome, or rejects with the refusal. */
export type CallOperation = (call: OperationCall) => Promise<Message>;

const unavailable: CallOperation = () => Promise.reject(new Error(operationsUnavailable));

/**
 * Returns the function that calls an operation. The server has no operations route yet, so every
 * call is refused; the step of #1633 that adds `POST /api/operations/:operation` replaces it.
 */
export const useCallOperation = (): CallOperation => unavailable;

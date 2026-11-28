import { AttemptId } from "@usine/core/attempt";
import { type Brand, Schema } from "effect";

/** A storage failure of an Attempt's journal, with the operation that failed. */
export class JournalError extends Schema.TaggedError<
  JournalError,
  Brand.Brand<"@usine/durable/coordinator/journal-error/JournalError">
>("@usine/durable/JournalError")("JournalError", {
  /** What failed, as a verb phrase such as "save the child's conversation". */
  operation: Schema.String,
  attemptId: AttemptId,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const cause = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Could not ${this.operation}: ${cause}`;
  }
}

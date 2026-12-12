import { Schema } from "effect";

export const IssueNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("IssueNumber"),
);
export type IssueNumber = typeof IssueNumber.Type;

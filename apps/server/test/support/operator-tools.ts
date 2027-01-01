import { operatorPermissions } from "@usine/api/permissions";

/** The operations without a tool: the event stream, and the whole reads of the editors. */
const WITHOUT_TOOL: ReadonlySet<string> = new Set([
  "changes",
  "configurationEntity",
  "configurationRevision",
]);

/** The tool names that a grant set lists: public tools and tools of each granted permission. */
export const expectedTools = (permissions: ReadonlyArray<"public" | "read" | "operate">) =>
  Object.entries(operatorPermissions)
    .filter(
      ([name, permission]) =>
        !WITHOUT_TOOL.has(name) && permissions.some((allowed) => allowed === permission),
    )
    .map(([name]) => name);

/** What names a harness accepts for a tool. */
export interface ToolNameRule {
  /** The longest name that the harness accepts, after any prefix it adds. */
  readonly maxLength: number;
  /** Names that the harness's own tools take. */
  readonly reserved: ReadonlySet<string>;
  readonly reservedPrefix?: string;
}

const CARRIED = /^[A-Za-z0-9_-]+$/;

export const acceptsGroup = (name: string, rule: ToolNameRule) =>
  CARRIED.test(name) &&
  !rule.reserved.has(name) &&
  (rule.reservedPrefix === undefined || !name.startsWith(rule.reservedPrefix));

export const acceptsToolName = (name: string, rule: ToolNameRule) =>
  name.length <= rule.maxLength && acceptsGroup(name, rule);

export const pluginToolAlias = (name: string, group: string, naming: "grouped" | "flat") =>
  naming === "flat" ? name.replace(".", "_") : name.slice(group.length + 1);

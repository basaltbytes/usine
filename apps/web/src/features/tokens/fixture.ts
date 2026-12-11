import { PluginOperationView } from "@usine/api/operations";
import { Schema } from "effect";

/** A loaded plugin's operation, as `GET /api/operations` lists it. */
export const recheckOperation = Schema.decodeSync(PluginOperationView)({
  name: "tool.recheck",
  plugin: "tool",
  label: "Check again",
  permission: "operate",
  scope: "repository",
  confirm: false,
  parameters: { type: "object" },
});

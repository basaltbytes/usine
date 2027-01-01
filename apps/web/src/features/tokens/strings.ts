export const title = "Tokens";
export const description = "Revoke a token to end access from that browser or device.";
export const empty = "No tokens";
export const revoke = "Revoke";
export const confirmRevoke = "Confirm revocation";
export const keepToken = "Keep token";
export const lastUsed = "Last used";
export const created = "Created";
export const expires = "Expires";
export const operationsLabel = "Operations";
export const noOperations = "No operations";
export const unknownOperationsLabel = "Unknown operations";
export const pluginOperationsLabel = "Plugin operations";
/** Follows the name of a listed operation that no loaded plugin declares. */
export const unloadedOperation = "unloaded";
export const unknownOperationsHint =
  "Unknown operation IDs. Edit scopes to remove or replace them.";

export const scopeCopy = {
  title: "Scopes",
  create: "Create token",
  name: "Token name",
  edit: "Edit scopes",
  save: "Save scopes",
  cancel: "Cancel",
  once: "Copy this token now. It will not be shown again.",
  none: "No permissions",
  session: "Browser session · Uses your role bindings",
  instance: "Instance admin",
  read: "Read",
  operate: "Operate",
  maintain: "Maintain",
  operations: "Operations",
  operationsHint: "Comma-separated operation IDs. Blank allows all operations in scope.",
  expires: "Expires",
  pluginOperations: "Plugin operations",
  pluginOperationsHint:
    "Allowed plugin operations. Each call still requires the operation's permission.",
  noPluginOperations: "No plugin operations available.",
  pluginOperationsUnread: "Could not load plugin operations.",
};

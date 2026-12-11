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
export const unloadedOperation = "no loaded plugin declares it";
export const unknownOperationsHint =
  "These IDs match no operation, so this token can't call them. Edit scopes to replace them.";

export const scopeCopy = {
  title: "Scopes",
  create: "Create token",
  name: "Token name",
  edit: "Edit scopes",
  save: "Save scopes",
  cancel: "Cancel",
  once: "Copy this token now. You cannot read it again.",
  none: "No permissions",
  session: "Browser session · Access follows your role bindings",
  instance: "Instance admin",
  read: "Read",
  operate: "Operate",
  maintain: "Maintain",
  operations: "Operations",
  operationsHint:
    "Operation IDs from the API reference, separated by commas. Leave empty to allow every operation the scopes permit.",
  expires: "Expires",
  pluginOperations: "Plugin operations",
  pluginOperationsHint:
    "Operations of loaded plugins that this token may call, and that an agent with it may call through the MCP tool callOperation. Each call also needs the operation's permission.",
  noPluginOperations: "No loaded plugin declares an operation.",
  pluginOperationsUnread: "The plugins' operations couldn't be read.",
};

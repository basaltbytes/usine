export const title = "Members";
export const adminAccess = "Role bindings control access to the instance and projects.";
export const loginLabel = "GitHub login";
export const addMember = "Add member";
/** Says why a personal identity has no **Add member**, in the server's words. */
export const personalIdentityMembers = (login: string) =>
  `This instance acts on GitHub as ${login}, so only ${login} can sign in. Create a GitHub App to add members.`;
export const adding = "Saving…";
export const removeMember = "Remove";
export const confirmRemove = "Confirm removal";
export const keepMember = "Keep member";
export const addedBy = "Added by";

export const memberTitle = "Member";
export const bindingsTitle = "Bindings";
export const actionsTitle = "Actions";
export const noBindings = "No bindings";
export const instanceScope = "Instance";

export const addBinding = "Add binding";

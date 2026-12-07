export const title = "Set up usine";
export const steps = {
  NoApp: {
    title: "Create your GitHub App",
    description:
      "No App credentials were found. Create an App for this instance so usine can work on your repositories.",
  },
  MissingKey: {
    title: "Recover your GitHub App",
    description:
      "App setup was started, but usable credentials are missing. Restore the App credentials below, or create another App.",
  },
  NeedsInstallation: {
    title: "Install your GitHub App",
    description:
      "The App credentials are saved. Install the App on the account that owns your repositories, with access to them. Return here when GitHub finishes.",
  },
  Repositories: {
    title: "Choose your repositories",
    description:
      "The App installation is connected. Add repositories from its installation to the registry, then create a project.",
  },
  Ready: {
    title: "Your instance is connected",
    description: "Your GitHub App, sign-in, and registry are ready.",
  },
};
/** The step heading when setup stops on a problem that installing the App doesn't fix. */
export const accessStep = {
  title: "Fix GitHub App access",
  description: "usine checked the App, the installation, and each repository in the registry.",
};
/** The heading of the access problems that don't stop setup. */
export const accessWarnings = "GitHub App access";
/** Tells screen readers that a fix link opens a GitHub page or the guide in a new tab. */
export const opensInNewTab = "(opens in a new tab)";
export const appName = "App name";
export const organizationLabel = "Organization (optional)";
export const organizationHint = "Leave this blank to create the App on your personal account.";
/** The organization hint for the account that owns `repositories`, by the account's type. */
export const ownerHint = {
  Organization: (organization: string, repositories: string) =>
    `${organization} owns ${repositories}, so the App must belong to ${organization}. An owner of ${organization}, or a GitHub App manager in ${organization}, can create it there; only an owner can install it.`,
  User: (user: string, repositories: string) =>
    `${user} owns ${repositories}. Leave this blank and sign in to GitHub as ${user} to create the App.`,
  Unknown: (owner: string) =>
    `Enter ${owner} if it's an organization; leave this blank if it's your personal account.`,
  Missing: (owner: string, repositories: string) =>
    `GitHub has no account named ${owner}. Correct ${repositories} in the registry before you create the App.`,
};
export const severalOwners = (owners: string) =>
  `The registry has repositories on ${owners}. usine works with one App installation, which covers one account, so keep the repositories of one account.`;
export const changeRegistry = "Change the registry";
export const moreItems = (count: number) => `${count} more`;
export const createApp = "Create App on GitHub";
export const creatingApp = "Opening GitHub…";
export const restoreTitle = "I already have an App";
export const restoreHelp =
  "Open your App settings on GitHub to generate a private key and find its App ID, client ID, and client secret. Restore your credential JSON here. Include client_id and client_secret to enable GitHub sign-in.";
export const credentialsLabel = "Credential JSON";
export const restore = "Save credentials";
export const saving = "Saving…";
export const recheck = "Check installation";
export const checking = "Checking…";
export const signInHelp =
  "Sign in through this App to become the instance’s first admin. Your setup session ends after sign-in.";
export const signIn = "Sign in with GitHub";
export const missingSignIn =
  "GitHub sign-in needs the App client ID and secret. Set USINE_GITHUB_CLIENT_ID and USINE_GITHUB_CLIENT_SECRET on the instance, then restart usine.";
export const pickRepositories = "Add repositories";
export const continueToInstance = "Open usine";

export const supervisorCopy = {
  title: "Supervisor",
  optional: "Optional",
  help: "Answers questions about runs, tasks, and code, from the page header.",
  save: "Save",
  saving: "Saving…",
  change: "Change supervisor",
  cancel: "Cancel",
  saveMessage: "Configure the supervisor in setup",
  chooseHarness: "Choose a harness.",
  beforeActivation: "Checked when usine opens",
  ready: "Ready",
  notReady: "Not ready",
};

export const openingInstance = "Opening usine…";
export const activationFailed = "usine could not start. Check the server log, then try again.";

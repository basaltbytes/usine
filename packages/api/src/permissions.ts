import { Schema } from "effect";
import { DocumentationApi } from "./api.ts";
import { AuthApi } from "./auth.ts";
import { OperatorApi } from "./operator/operator.ts";
import { ProviderApi } from "./providers.ts";
import { SetupApi } from "./setup.ts";
import { VersionsApi } from "./versions.ts";

/** The credential or permission that an operation requires. */
export const OperationPermission = Schema.Literals([
  "public",
  "read",
  "operate",
  "maintain",
  "admin",
  "session",
  "tokens",
  "local",
  "setup",
]);
export type OperationPermission = typeof OperationPermission.Type;

type MemberPermission = "public" | "read" | "operate" | "maintain" | "admin";

/**
 * The minimum permission of each operation of the operator group. The route policy checks it; the
 * server checks the operation's target when it runs.
 */
export const operatorPermissions = {
  upgradeStatus: "admin",
  checkUpgrade: "admin",
  cancelUpgrade: "admin",
  requestUpgrade: "admin",
  serverVersion: "public",
  serverReady: "public",
  changes: "read",
  workers: "admin",
  github: "read",
  githubAccess: "admin",
  overview: "read",
  dismissNeed: "admin",
  undoDismissNeed: "admin",
  agents: "read",
  editAndRetry: "operate",
  retryWithCurrentAgent: "operate",
  runAgain: "operate",
  intervene: "operate",
  resetCycleBudget: "operate",
  detail: "read",
  runTranscript: "read",
  runText: "read",
  runOutput: "read",
  githubChanges: "read",
  approve: "operate",
  resolveFailure: "operate",
  applyCiLabels: "operate",
  rerunWorkflow: "operate",
  retryEffect: "operate",
  pickOutcome: "operate",
  retry: "operate",
  cancel: "operate",
  project: "read",
  boardLaneItems: "read",
  pullRequestFiles: "read",
  projectBlob: "read",
  commitChecks: "read",
  activity: "read",
  projectTask: "read",
  createIssue: "operate",
  moveProjectItem: "operate",
  pauseProjectLoop: "operate",
  unpauseProjectLoop: "operate",
  moveBoardItem: "operate",
  mergeCheck: "read",
  mergePullRequest: "maintain",
  runWorkerPreflight: "admin",
  runPluginPreflight: "admin",
  checkGitHubAccess: "admin",
  discardLeftovers: "admin",
  pause: "operate",
  unpause: "operate",
  taskRuns: "read",
  task: "read",
  item: "read",
  checkLoop: "maintain",
  previewLoop: "read",
  configurationHead: "read",
  configurationWrites: "read",
  configurationCapabilities: "read",
  configurationModels: "read",
  configurationPlugins: "read",
  configurationTemplate: "read",
  configurationRepositories: "admin",
  configurationLabels: "read",
  configurationRevisions: "read",
  configurationRevision: "read",
  configurationRevisionChanges: "read",
  configurationEntity: "read",
  configurationEntityText: "read",
  replaceConfigurationEntity: "maintain",
  deleteConfigurationEntity: "maintain",
  draftConfigurationEntity: "maintain",
  revertConfigurationRevision: "maintain",
  configuration: "read",
  desk: "read",
  statistics: "read",
  runStatistics: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.operator.endpoints, MemberPermission>;

/** Minimum route permissions; the conversation's scope is checked when it is read. */
export const conversationPermissions = {
  conversationStatus: "read",
  unreadConversations: "read",
  conversations: "read",
  startConversation: "operate",
  conversation: "read",
  conversationEvents: "read",
  uploadAttachment: "operate",
  conversationAttachment: "read",
  postMessage: "operate",
  markRead: "read",
  archiveConversation: "read",
  unarchiveConversation: "read",
  cancelTurn: "operate",
  moveTurnToInstance: "operate",
  answerRequest: "operate",
  supervisorGrants: "read",
  revokeSupervisorGrant: "operate",
  supervisorActions: "read",
} as const satisfies Record<
  keyof typeof OperatorApi.groups.conversation.endpoints,
  "read" | "operate"
>;

/** Every member reads and changes their own computers, and nobody else's. */
export const computerPermissions = {
  computers: "read",
  renameComputer: "read",
  removeComputer: "read",
  checkComputer: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.computer.endpoints, "read">;

/** Minimum route permissions; the run's project is checked when its output is read. */
export const walkthroughPermissions = {
  review: "read",
  saveReview: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.walkthrough.endpoints, "read">;

/** Minimum route permissions; each view checks its target, or filters its result, as it reads. */
export const viewsPermissions = {
  navigation: "read",
  attention: "read",
  overview: "read",
  projectBoard: "read",
  project: "read",
  taskPage: "read",
  taskHistory: "read",
  pullRequestFiles: "read",
  run: "read",
  configuration: "read",
  desk: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.views.endpoints, "read">;

/**
 * Minimum route permissions: the operations route checks the permission that the called
 * operation's descriptor declares, on its scope, and every member reads the plugins' operations.
 */
export const operationsPermissions = {
  callOperation: "read",
  pluginOperations: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.operations.endpoints, "read">;

/** Every member reads the instance's message catalog. */
export const catalogPermissions = {
  messages: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.catalog.endpoints, "read">;

/** The sign-in paths that a request reaches without a session or token. */
export const publicAuthPaths: ReadonlySet<string> = new Set([
  AuthApi.endpoints.appRequest.path,
  AuthApi.endpoints.appToken.path,
  AuthApi.endpoints.authorize.path,
  AuthApi.endpoints.authorizeSignIn.path,
  "/api/health",
  "/api/auth/github",
  "/api/auth/callback",
  "/api/auth/device",
  "/api/auth/device/poll",
  "/api/auth/link/consume",
  "/api/auth/info",
]);

/** Credential requirements for every sign-in and member endpoint. */
export const authPermissions = {
  health: "public",
  info: "public",
  consumeLink: "public",
  appRequest: "public",
  appToken: "public",
  authorize: "public",
  authorizeSignIn: "public",
  decide: "public",
  github: "public",
  callback: "public",
  device: "public",
  pollDevice: "public",
  session: "session",
  signOut: "session",
  link: "local",
  members: "admin",
  addMember: "admin",
  removeMember: "admin",
  tokens: "tokens",
  createToken: "tokens",
  setScopes: "tokens",
  revokeToken: "tokens",
} as const satisfies Record<
  keyof typeof AuthApi.endpoints,
  "public" | "session" | "local" | "admin" | "tokens"
>;

/** Setup accepts instance admins and the initial bootstrap session. */
export const setupPermissions = {
  status: "setup",
  identity: "setup",
  manifest: "setup",
  appStart: "public",
  callback: "public",
  restore: "setup",
  replaceApp: "setup",
  activate: "setup",
  runtime: "setup",
} as const satisfies Record<keyof typeof SetupApi.endpoints, "setup" | "public">;

const groupPermissions = {
  [OperatorApi.groups.operator.identifier]: operatorPermissions,
  [OperatorApi.groups.conversation.identifier]: conversationPermissions,
  [OperatorApi.groups.computer.identifier]: computerPermissions,
  [OperatorApi.groups.walkthrough.identifier]: walkthroughPermissions,
  [OperatorApi.groups.views.identifier]: viewsPermissions,
  [OperatorApi.groups.operations.identifier]: operationsPermissions,
  [OperatorApi.groups.catalog.identifier]: catalogPermissions,
  [AuthApi.identifier]: authPermissions,
  [SetupApi.identifier]: setupPermissions,
  [ProviderApi.identifier]: Object.fromEntries(
    Object.keys(ProviderApi.endpoints).map((identifier) => [identifier, "setup" as const]),
  ),
  [DocumentationApi.identifier]: { openapi: "public" },
  [VersionsApi.identifier]: { read: "public" },
} satisfies Record<string, Readonly<Record<string, OperationPermission>>>;

/** The permission of every published operation, keyed by OpenAPI operation ID (`operator.approve`). */
export const operationPermissions: ReadonlyMap<string, OperationPermission> = new Map(
  Object.entries(groupPermissions).flatMap(([group, permissions]) =>
    Object.entries(permissions).map(([identifier, permission]) => [
      `${group}.${identifier}`,
      permission,
    ]),
  ),
);

/** The operator paths that a GET request reaches without a session or token. */
export const publicOperatorPaths: ReadonlySet<string> = new Set([
  OperatorApi.groups.operator.endpoints.serverVersion.path,
  OperatorApi.groups.operator.endpoints.serverReady.path,
  DocumentationApi.endpoints.openapi.path,
  VersionsApi.endpoints.read.path,
  SetupApi.endpoints.callback.path,
  SetupApi.endpoints.appStart.path,
]);

/** The routes that tell a client of any version which versions the server runs. */
export const versionReadPaths: ReadonlySet<string> = new Set([
  OperatorApi.groups.operator.endpoints.serverVersion.path,
  VersionsApi.endpoints.read.path,
]);

import { AuthApi } from "@usine/api/auth";

/** The sign-in paths that a request reaches without a session or token. */
export const publicAuthPaths = new Set([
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

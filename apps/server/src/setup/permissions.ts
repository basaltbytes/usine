import { SetupApi } from "@usine/api/setup";

/** Setup accepts instance admins and the initial bootstrap session. */
export const setupPermissions = {
  status: "setup",
  identity: "setup",
  manifest: "setup",
  callback: "public",
  restore: "setup",
  replaceApp: "setup",
  activate: "setup",
  runtime: "setup",
} as const satisfies Record<keyof typeof SetupApi.endpoints, "setup" | "public">;

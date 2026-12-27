// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect generates no RSA keys.
import { generateKeyPairSync } from "node:crypto";

/** Returns a new private key in the PEM format that GitHub gives an App. */
export const appPrivateKey = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs1", format: "pem" })
    .toString();

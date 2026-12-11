import { HttpApiMiddleware } from "effect/http-api";
import { operatorErrors } from "./errors.ts";

/**
 * Server middleware for the operator API that refuses cross-site origins before decoding requests
 * and maps failures to operator envelopes. Servers must provide it; generated clients don't need
 * it.
 */
export class OperatorHttpPolicy extends HttpApiMiddleware.Service<OperatorHttpPolicy>()(
  "@usine/api/OperatorHttpPolicy",
  {
    /** The operator error envelopes that this middleware can return. */
    error: operatorErrors,
  },
) {}

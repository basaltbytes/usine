import { HttpApiMiddleware } from "effect/http-api";
import { sharedErrors } from "../errors/errors.ts";

/**
 * Server middleware for the operator API that checks each request's credential and permission,
 * refuses cross-site origins, and answers a request that doesn't decode. Servers must provide it;
 * generated clients don't need it.
 */
export class OperatorHttpPolicy extends HttpApiMiddleware.Service<OperatorHttpPolicy>()(
  "@usine/api/OperatorHttpPolicy",
  {
    /** The errors that every operator endpoint can answer: `access.denied`, `request.invalid`, `auth.unauthenticated`, `auth.cross_site_request`, and `api.version_mismatch`. */
    error: sharedErrors,
  },
) {}

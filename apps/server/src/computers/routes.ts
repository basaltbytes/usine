import { LINK_PATH } from "@usine/api/computer/link";
import {
  AccessDenied,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  StoreFailed,
  Unavailable,
} from "@usine/api/errors";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import type { Authentication } from "../auth/authentication.ts";
import { serveLink } from "./link.ts";
import { type Downloads, serveSource } from "./source.ts";

const SOURCE_PATH = "/api/computers/:computer/sources/:owner/:name/:revision";

const refusals = [
  AccessDenied,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  StoreFailed,
  Unavailable,
] as const;
const Refusal = Schema.Union(refusals);

const refused = (error: typeof Refusal.Type) =>
  HttpServerResponse.schemaJson(Refusal)(error, {
    status: refusals.find(({ code }) => code === error.code)?.status ?? 500,
  }).pipe(Effect.orDie);

/**
 * The routes that only a member's computer calls: its link, and the sources of the turns that it
 * runs. They aren't operations of the operator API. Install the auth guard on them.
 */
export const computerRoutes = (authentication: Authentication["Service"]) =>
  Layer.unwrap(
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) => {
      const downloads: Downloads = new Map();
      return Layer.mergeAll(
        HttpRouter.add(
          "GET",
          LINK_PATH,
          serveLink(authentication, `GET ${LINK_PATH}`).pipe(
            Effect.catchIf(Schema.is(Refusal), refused),
          ),
        ),
        HttpRouter.add(
          "GET",
          SOURCE_PATH,
          serveSource(authentication, `GET ${SOURCE_PATH}`, downloads).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.catchIf(Schema.is(Refusal), refused),
          ),
        ),
      );
    }),
  );

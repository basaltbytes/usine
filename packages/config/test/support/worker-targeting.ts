import { NodeServices } from "@effect/platform-node";
import { ConfigurationRevisionNumber } from "../../src/configuration/store.ts";
import { ConfigurationFolder } from "../../src/configuration/folder.ts";
import { InstanceFolder } from "../../src/instance-folder.ts";
import { DateTime, Layer, Option } from "effect";
import { testParserLayer } from "./streams.ts";

export const configLayer = Layer.mergeAll(
  testParserLayer,
  ConfigurationFolder.layer.pipe(Layer.provide(testParserLayer)),
  InstanceFolder.layer.pipe(Layer.provide(testParserLayer)),
).pipe(Layer.provideMerge(NodeServices.layer));

export const twoWorkerYaml = `version: 2
repos:
  - name: acme/app
projects:
  - id: app
    name: App
    repositories: [acme/app]
workers:
  - name: worker-a
    kind: local
  - name: worker-b
    kind: local
`;

export const heterogeneousSshYaml = `version: 2
repos:
  - name: acme/app
projects:
  - id: app
    name: App
    repositories: [acme/app]
workers:
  - name: dedicated-host
    kind: ssh
    destination: dedicated.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [opencode-go]
  - name: pool-worker
    kind: ssh
    destination: pool.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [openai-responses]
`;

export const metadata = {
  actor: Option.none(),
  time: DateTime.makeUnsafe("2026-10-19T12:00:00Z"),
  message: Option.none(),
  saver: undefined,
};

export const zero = ConfigurationRevisionNumber.make(0);

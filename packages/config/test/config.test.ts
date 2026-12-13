import { jsonKey } from "@usine/core/json-key";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Source } from "@usine/expression/expression-engine";
import { Effect, FileSystem, Layer, Logger, Option, Result, Schema } from "effect";
import { IpNetwork } from "effect/net";
import { InstanceFolder } from "../src/instance-folder.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { loopReferenceFailure, referenceIndex } from "../src/instance/references.ts";
import { ManagedRepo, UsineConfig } from "../src/factory.ts";
import { declaredLabelNames, labelChangeAt, LoopFile } from "../src/loop.ts";
import { LoopName } from "@usine/core/loop";
import { LoopGreenLabels, LoopLabelChange, LoopOutcome } from "@usine/core/loop";
import { ConfigFileError, InstancePath } from "../src/file.ts";
import { StreamName } from "@usine/core/plugin";
import { Trigger, triggerCondition, triggerLabelMatch } from "../src/stream/trigger.ts";
import { GitHubLabelName } from "@usine/core/label";
import {
  formatLoop,
  ConfigParser,
  makeConfigParser,
  RETIRED_CI_ON_GREEN_MESSAGE,
  INSTANCE_LABELS_MESSAGE,
  RETIRED_OUTCOME_LABELS_MESSAGE,
  VERSION_1_LABELS_MESSAGE,
} from "../src/parser.ts";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { makeStreamCatalog } from "../src/stream/catalog.ts";
import { testParserLayer, testStreams } from "./support/streams.ts";
import { matchesSelector } from "../src/selector.ts";
import { updateFrontmatter, updateYaml, YamlEdit } from "../src/yaml/writer.ts";

const instanceFolderLayer = InstanceFolder.layer.pipe(
  Layer.provide(Layer.mergeAll(testParserLayer, NodeFileSystem.layer, NodePath.layer)),
);
const acceptanceRoot = InstanceDirectory.make(
  decodeURIComponent(new URL("./fixtures/acceptance", import.meta.url).pathname),
);

describe("ConfigParser", () => {
  it.effect(
    "parses exact HTTPS or local HTTP auth origins and rejects unsafe origin settings",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const file = InstancePath.make("usine.yaml");
        const config = yield* parser.parseUsineYaml(
          file,
          "version: 1\nrepos: []\nauth:\n  origins: [https://client.example, http://localhost:5173, myapp://client]\n",
        );
        expect(config.auth.origins).toEqual([
          "https://client.example",
          "http://localhost:5173",
          "myapp://client",
        ]);
        for (const origin of [
          "*",
          "null",
          "file://x",
          "javascript:x",
          "myapp://",
          "blob://app",
          "http://remote.example",
          "https://client.example/",
          "https://user:pass@client.example",
          "https://client.example?query=1",
          "https://client.example#fragment",
        ]) {
          const result = yield* parser
            .parseUsineYaml(file, `version: 1\nrepos: []\nauth:\n  origins: ["${origin}"]\n`)
            .pipe(Effect.result);
          expect(Result.isFailure(result), origin).toBe(true);
        }
        const launchOnly = yield* parser
          .parseUsineYaml(file, "version: 1\nrepos: []\nauth:\n  ui_url: https://app.acme.dev\n")
          .pipe(Effect.result);
        expect(Result.isFailure(launchOnly)).toBe(true);
        const typo = yield* parser
          .parseUsineYaml(file, "version: 1\nrepos: []\nauth:\n  orgins: []\n")
          .pipe(Effect.result);
        expect(Result.isFailure(typo)).toBe(true);
        expect(config.auth.trustedProxies).toEqual([]);
        const proxied = yield* parser.parseUsineYaml(
          file,
          "version: 1\nrepos: []\nauth:\n  trusted_proxies: [127.0.0.1/32, ::1/128]\n",
        );
        expect(proxied.auth.trustedProxies.map(IpNetwork.format)).toEqual([
          "127.0.0.1/32",
          "::1/128",
        ]);
        for (const proxy of ["127.0.0.1", "10.0.0.1/8", "localhost"]) {
          const result = yield* parser
            .parseUsineYaml(file, `version: 1\nrepos: []\nauth:\n  trusted_proxies: ["${proxy}"]\n`)
            .pipe(Effect.result);
          expect(Result.isFailure(result), proxy).toBe(true);
        }
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("applies usine.yaml defaults and rejects unknown keys", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\nrepos: []\nsettings: {}\n",
      );

      expect(config.settings.upgradeChannel).toBe("latest");
      expect(config.settings.upgradeMode).toBe("propose");
      expect(config.settings.ciPollInterval).toBe(60);
      expect(config.settings.maxChildren).toBe(4);
      expect(config.settings.webPages).toBe("all");
      expect(config.settings.outputRetentionDays).toEqual(Option.none());
      expect(config.workers).toHaveLength(1);
      expect(config.workers[0]?.name).toBe("local");
      expect(config.repos).toEqual([]);
      expect(config.plugins).toEqual({});
      expect(Option.isNone(config.operator)).toBe(true);

      const configuredWorker = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        [
          "version: 1",
          "repos: []",
          "settings:",
          "  ci_poll_interval: 30",
          "  upgrade_channel: next",
          "  upgrade_mode: automatic",
          "  max_children: 2",
          "workers:",
          "  - name: remote",
          "    kind: exe.dev",
          "  - name: fast",
          "    kind: local",
          "    max_concurrent_attempts: 2",
        ].join("\n"),
      );
      expect(configuredWorker.settings.upgradeChannel).toBe("next");
      expect(configuredWorker.settings.upgradeMode).toBe("automatic");
      const badChannel = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          "version: 1\nrepos: []\nsettings:\n  upgrade_channel: nightly\n",
        )
        .pipe(Effect.flip);
      expect(badChannel.stage).toBe("schema");
      const essential = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\nrepos: []\nsettings:\n  web_pages: essential\n",
      );
      expect(essential.settings.webPages).toBe("essential");
      const exported = yield* Schema.encodeEffect(UsineConfig)(essential);
      expect(exported.settings?.web_pages).toBe("essential");
      const badPages = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          "version: 1\nrepos: []\nsettings:\n  web_pages: minimal\n",
        )
        .pipe(Effect.flip);
      expect(badPages.stage).toBe("schema");
      const retained = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\nrepos: []\nsettings:\n  output_retention_days: 30\n",
      );
      expect(retained.settings.outputRetentionDays).toEqual(Option.some(30));
      const exportedRetention = yield* Schema.encodeEffect(UsineConfig)(retained);
      expect(exportedRetention.settings?.output_retention_days).toBe(30);
      const badRetention = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          "version: 1\nrepos: []\nsettings:\n  output_retention_days: 0\n",
        )
        .pipe(Effect.flip);
      expect(badRetention.stage).toBe("schema");
      expect(configuredWorker.settings.ciPollInterval).toBe(30);
      expect(configuredWorker.settings.maxChildren).toBe(2);
      expect(configuredWorker.workers[0]?.maxConcurrentAttempts).toBe(1);
      expect(configuredWorker.workers[1]?.maxConcurrentAttempts).toBe(2);

      const noWorkers = yield* parser
        .parseUsineYaml(InstancePath.make("usine.yaml"), "version: 1\nrepos: []\nworkers: []\n")
        .pipe(Effect.flip);
      expect(noWorkers.stage).toBe("schema");

      const failure = yield* parser
        .parseUsineYaml(InstancePath.make("usine.yaml"), "version: 1\nrepos: []\nenabled: true\n")
        .pipe(Effect.flip);
      expect(failure.stage).toBe("schema");
      expect(failure.message).toContain('["enabled"]');
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("parses the tracing block, defaults service_name, and rejects other URLs", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (tracing: ReadonlyArray<string>) =>
        parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["version: 1", "repos: []", ...tracing].join("\n"),
        );

      expect(Option.isNone((yield* parse([])).tracing)).toBe(true);
      const decodedValue2 = yield* parse([
        "tracing:",
        "  otlp_url: http://localhost:4318/v1/traces",
      ]);
      const defaulted = Option.getOrNull(decodedValue2.tracing);
      expect(defaulted?.otlpUrl.href).toBe("http://localhost:4318/v1/traces");
      expect(defaulted?.serviceName).toBe("usine");

      const named = Option.getOrNull(
        (yield* parse([
          "tracing:",
          "  otlp_url: https://collector.internal/v1/traces",
          "  service_name: usine-eu",
        ])).tracing,
      );
      expect(named?.serviceName).toBe("usine-eu");

      for (const tracing of [
        ["tracing: {}"],
        ["tracing:", "  otlp_url: localhost:4318"],
        ["tracing:", "  otlp_url: grpc://localhost:4317"],
        ["tracing:", "  otlp_url: http://localhost:4318/v1/traces", '  service_name: " "'],
        ["tracing:", "  otlpUrl: http://localhost:4318/v1/traces"],
      ]) {
        const failure = yield* parse(tracing).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
      }
      for (const otlpUrl of [
        "https://user:token@collector.example/v1/traces",
        "https://collector.example/v1/traces?api_key=token",
      ]) {
        const failure = yield* parse(["tracing:", `  otlp_url: ${otlpUrl}`]).pipe(Effect.flip);
        expect(failure.message).toContain("authenticate in a collector next to usine up");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect(
    "reads the GitHub identity, defaults to the App, and refuses a personal identity with a worker that isn't local or with webhook hints",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const parse = (lines: ReadonlyArray<string>) =>
          parser.parseUsineYaml(
            InstancePath.make("usine.yaml"),
            ["version: 1", "repos: []", ...lines].join("\n"),
          );

        expect((yield* parse([])).github.identity).toBe("app");
        const personal = yield* parse(["github:", "  identity: personal"]);
        expect(personal.github.identity).toBe("personal");
        const exported = yield* Schema.encodeEffect(UsineConfig)(personal);
        expect(exported.github).toEqual({ identity: "personal" });

        const unknown = yield* parse(["github:", "  identity: token"]).pipe(Effect.flip);
        expect(unknown.stage).toBe("schema");
        const remote = yield* parse([
          "github:",
          "  identity: personal",
          "workers:",
          "  - name: laptop",
          "    kind: local",
          "  - name: build",
          "    kind: ssh",
          "    destination: usine@203.0.113.7",
          "    root: /work",
        ]).pipe(Effect.flip);
        expect(remote.stage).toBe("schema");
        expect(remote.message).toContain(
          "github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.",
        );
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("parses an ssh Worker's address and refuses it on other kinds", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (workers: ReadonlyArray<string>) =>
        parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["version: 1", "repos: []", "workers:", ...workers].join("\n"),
        );
      const configured = yield* parse([
        "  - name: eu-one",
        "    kind: ssh",
        "    destination: usine@203.0.113.7",
        "    identity_file: ~/.ssh/usine_worker",
        "    port: 2222",
        "    root: /home/usine/.usine",
        "    max_concurrent_attempts: 2",
        "  - name: eu-two",
        "    kind: ssh",
        "    destination: eu-two",
        "    root: /srv/usine",
        "    min_free_disk_gib: 20",
        "    gateway:",
        "      domain: gw.internal",
        "      destination: usine-gateway",
        "      admin_port: 7071",
        "      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN",
        "      llm_providers: [anthropic-messages]",
        "    container:",
        "      image: registry.example:5000/usine/worker:custom",
        "      cpus: 1.5",
        "      memory_mib: 6144",
        "      pids: 2048",
        "      shm_size_mib: 1024",
        "      tmpfs_size_mib: 3072",
      ]);
      const [first, second] = configured.workers;
      expect(first?.kind).toBe("ssh");
      expect(second?.kind).toBe("ssh");
      if (first?.kind !== "ssh" || second?.kind !== "ssh") return;
      expect(Option.getOrNull(first.destination)).toBe("usine@203.0.113.7");
      expect(Option.isNone(first.provisioner)).toBe(true);
      expect(Option.getOrNull(first.identityFile)).toBe("~/.ssh/usine_worker");
      expect(Option.getOrNull(first.port)).toBe(2222);
      expect(first.root).toBe("/home/usine/.usine");
      expect(first.maxConcurrentAttempts).toBe(2);
      expect(Option.isNone(first.gateway)).toBe(true);
      expect(Option.isNone(second.identityFile) && Option.isNone(second.port)).toBe(true);
      expect(Option.isNone(first.minFreeDiskGib)).toBe(true);
      expect(Option.getOrNull(second.minFreeDiskGib)).toBe(20);
      const gateway = Option.getOrNull(second.gateway);
      expect(gateway?.domain).toBe("gw.internal");
      expect(gateway?.destination).toBe("usine-gateway");
      expect(gateway?.adminPort).toBe(7071);
      expect(gateway?.adminTokenEnv).toBe("USINE_GATEWAY_ADMIN_TOKEN");
      expect(gateway?.llmProviders).toEqual(["anthropic-messages"]);
      const containerOf = ({
        image,
        cpus,
        memoryMib,
        pids,
        shmSizeMib,
        tmpfsSizeMib,
      }: typeof first.container) => ({
        image: Option.getOrNull(image),
        cpus: Option.getOrNull(cpus),
        memoryMib: Option.getOrNull(memoryMib),
        pids: Option.getOrNull(pids),
        shmSizeMib: Option.getOrNull(shmSizeMib),
        tmpfsSizeMib: Option.getOrNull(tmpfsSizeMib),
      });
      // Unset limits are derived from the machine at preflight.
      expect(containerOf(first.container)).toEqual({
        image: null,
        cpus: null,
        memoryMib: null,
        pids: null,
        shmSizeMib: null,
        tmpfsSizeMib: null,
      });
      expect(containerOf(second.container)).toEqual({
        image: "registry.example:5000/usine/worker:custom",
        cpus: 1.5,
        memoryMib: 6144,
        pids: 2048,
        shmSizeMib: 1024,
        tmpfsSizeMib: 3072,
      });

      const encoded = yield* Schema.encodeEffect(UsineConfig)(configured);
      const decodedValue7 = jsonKey(encoded);
      const reloaded = yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), decodedValue7);
      expect(reloaded).toEqual(configured);

      const gatewayOf = (lines: ReadonlyArray<string>) => [
        "  - name: eu",
        "    kind: ssh",
        "    destination: eu",
        "    root: /srv",
        "    gateway:",
        ...lines.map((line) => `      ${line}`),
      ];
      const valid = [
        "domain: gw.internal",
        "destination: root@203.0.113.30",
        "admin_token_env: GATEWAY_TOKEN",
      ];
      const withTailnet = yield* parse([
        ...gatewayOf(valid),
        "    tailnet: { gateway_address: 100.64.0.2 }",
      ]);
      const [tailnetWorker] = withTailnet.workers;
      assert(tailnetWorker?.kind === "ssh");
      expect(Option.map(tailnetWorker.tailnet, ({ gatewayAddress }) => gatewayAddress)).toEqual(
        Option.some("100.64.0.2"),
      );
      const tailnetEncoded = yield* Schema.encodeEffect(UsineConfig)(withTailnet);
      const reloadedTailnet = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        jsonKey(tailnetEncoded),
      );
      expect(reloadedTailnet).toEqual(withTailnet);
      const withDefaults = yield* parse(gatewayOf(valid));
      const [only] = withDefaults.workers;
      expect(
        only?.kind === "ssh" &&
          Option.map(only.gateway, ({ adminPort, llmProviders }) => ({ adminPort, llmProviders })),
      ).toEqual(Option.some({ adminPort: 7070, llmProviders: [] }));
      const [both] = (yield* parse(
        gatewayOf([...valid, "llm_providers: [anthropic-messages, openai-responses]"]),
      )).workers;
      expect(
        both?.kind === "ssh" && Option.map(both.gateway, ({ llmProviders }) => llmProviders),
      ).toEqual(Option.some(["anthropic-messages", "openai-responses"]));

      const legacy = yield* parse(gatewayOf([...valid, "llm_providers: [anthropic, openai]"]));
      const [migrated] = legacy.workers;
      expect(
        migrated?.kind === "ssh" &&
          Option.map(migrated.gateway, ({ llmProviders }) => llmProviders),
      ).toEqual(Option.some(["anthropic-messages", "openai-responses"]));
      const encodedLegacy = yield* Schema.encodeEffect(UsineConfig)(legacy);
      expect(jsonKey(encodedLegacy)).toContain(
        '"llm_providers":["anthropic-messages","openai-responses"]',
      );

      for (const workers of [
        gatewayOf([...valid, "llm_providers: [gemini]"]),
        gatewayOf([...valid, "llm_providers: [openai, openai-responses]"]),
        gatewayOf([...valid, "llm_providers: [openai-responses, openai-responses]"]),
        gatewayOf(["domain: GW.internal", ...valid.slice(1)]),
        gatewayOf([valid[0] ?? "", "destination: -oProxyCommand=sh", valid[2] ?? ""]),
        gatewayOf([valid[0] ?? "", valid[2] ?? ""]),
        gatewayOf([...valid, "admin_port: 0"]),
        gatewayOf([...valid.slice(0, 2), "admin_token_env: sk-ant-0123"]),
        gatewayOf([...valid, "admin_token: secret"]),
        ...[
          "{ gateway_address: 192.168.1.2 }",
          "{ gateway_address: 100.64.0.2, client_id_env: TS_CLIENT }",
          "{ gatewayAddress: 100.64.0.2 }",
          "{}",
        ].map((tailnet) => [...gatewayOf(valid), `    tailnet: ${tailnet}`]),
        [...gatewayOf(valid).slice(0, 4), "    tailnet: { gateway_address: 100.64.0.2 }"],
        [
          ...gatewayOf(valid).filter((line) => !line.includes("destination: eu")),
          "    tailnet: { gateway_address: 100.64.0.2 }",
          "    provisioner: { provider: hetzner, token_env: HCLOUD_TOKEN, server_type: cx33, location: nbg1, image: usine-worker, network: usine-gateway }",
        ],
        ["  - name: here", "    kind: local", "    root: /srv/usine"],
        ["  - name: eu", "    kind: ssh", "    root: /srv/usine"],
        ["  - name: eu", "    kind: ssh", "    destination: -oProxyCommand=sh", "    root: /srv"],
        ["  - name: eu", "    kind: ssh", "    destination: eu", "    root: srv/usine"],
        ["  - name: eu", "    kind: ssh", "    destination: eu", "    root: /srv/usine/"],
        ["  - name: eu", "    kind: ssh", "    destination: eu", "    root: /srv", "    port: 0"],
        ["  - name: eu", "    kind: ssh", "    destination: eu", "    root: /srv", "    user: x"],
        ...["min_free_disk_gib: -1", "min_free_disk_gib: 1.5", "minFreeDiskGib: 20"].map((line) => [
          "  - name: eu",
          "    kind: ssh",
          "    destination: eu",
          "    root: /srv",
          `    ${line}`,
        ]),
        ...[
          "image: --privileged",
          "image: ghcr.io/usine/worker latest",
          "cpus: 0",
          "memory_mib: 128",
          "pids: 0",
          "memoryMib: 4096",
          "shm_size_mib: 0",
          "tmpfs_size_mib: -1",
          "shm_size_mib: 1.5",
          "tmpfs_size_mib: 1.5",
          "shmSizeMib: 2048",
          "tmpfsSizeMib: 2048",
        ].map((line) => [
          "  - name: eu",
          "    kind: ssh",
          "    destination: eu",
          "    root: /srv",
          "    container:",
          `      ${line}`,
        ]),
      ]) {
        const failure = yield* parse(workers).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("parses a cloudflare Worker and refuses malformed sandbox settings", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (workers: ReadonlyArray<string>) =>
        parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["version: 1", "repos: []", "workers:", ...workers].join("\n"),
        );
      const base = [
        "  - name: cf-one",
        "    kind: cloudflare",
        "    worker_url: https://usine-sandboxes.acme.workers.dev",
        "    access_client_id_env: USINE_CF_ACCESS_CLIENT_ID",
        "    access_client_secret_env: USINE_CF_ACCESS_CLIENT_SECRET",
        "    image: usine",
      ];
      const configured = yield* parse([
        ...base,
        "    max_concurrent_attempts: 3",
        "    llm_providers:",
        "      - provider: anthropic",
        "        api_key_env: ANTHROPIC_API_KEY",
        "      - provider: openai",
        "        api_key_env: OPENAI_API_KEY",
      ]);
      const [worker] = configured.workers;
      expect(worker?.kind).toBe("cloudflare");
      if (worker?.kind !== "cloudflare") return;
      expect(worker.workerUrl.origin).toBe("https://usine-sandboxes.acme.workers.dev");
      expect(worker.accessClientIdEnv).toBe("USINE_CF_ACCESS_CLIENT_ID");
      expect(worker.accessClientSecretEnv).toBe("USINE_CF_ACCESS_CLIENT_SECRET");
      expect(worker.image).toBe("usine");
      expect(worker.instanceType).toBe("standard-4");
      expect(worker.maxConcurrentAttempts).toBe(3);
      expect(worker.llmProviders.map(({ provider, apiKeyEnv }) => [provider, apiKeyEnv])).toEqual([
        ["anthropic", "ANTHROPIC_API_KEY"],
        ["openai", "OPENAI_API_KEY"],
      ]);
      const defaults = yield* parse([...base, "    instance_type: standard-2"]);
      const [sized] = defaults.workers;
      expect(sized?.kind === "cloudflare" && [sized.instanceType, sized.llmProviders]).toEqual([
        "standard-2",
        [],
      ]);

      const replace = (key: string, line: string) =>
        base.map((entry) => (entry.trimStart().startsWith(`${key}:`) ? line : entry));
      for (const workers of [
        replace("worker_url", "    worker_url: http://usine-sandboxes.acme.workers.dev"),
        replace("worker_url", "    worker_url: https://usine-sandboxes.acme.workers.dev/api"),
        replace("worker_url", "    worker_url: https://id:secret@usine.acme.workers.dev"),
        replace("access_client_id_env", "    access_client_id_env: 0123abcd.access"),
        replace("image", "    image: registry.cloudflare.com/acme/usine:1"),
        [...base, "    instance_type: standard-5"],
        [...base, "    access_client_secret: secret"],
        [
          ...base,
          "    llm_providers:",
          "      - { provider: anthropic, api_key_env: ANTHROPIC_API_KEY }",
          "      - { provider: anthropic, api_key_env: OTHER_KEY }",
        ],
        [...base, "    llm_providers: [{ provider: gemini, api_key_env: GEMINI_API_KEY }]"],
        base.filter((line) => !line.includes("image")),
      ]) {
        const failure = yield* parse(workers).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("decodes and round-trips boxd snapshot settings with defaults", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const yaml = `version: 1
repos: []
workers:
  - name: boxd-pool
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
`;
      const parsed = yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), yaml);
      const worker = parsed.workers[0];
      assert(worker?.kind === "ssh" && Option.isSome(worker.provisioner));
      const settings = worker.provisioner.value;
      assert(settings.provider === "boxd");
      assert.deepStrictEqual(settings.region, Option.none());
      assert.deepStrictEqual(settings.endpoint, Option.none());
      assert.deepStrictEqual(settings.size, Option.none());
      assert.isTrue(settings.isolated);
      const custom = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        yaml +
          "      region: eu-own-1\n      endpoint: https://boxd.example.com:9443\n      size: 1x32\n",
      );
      const customWorker = custom.workers[0];
      assert(customWorker?.kind === "ssh" && Option.isSome(customWorker.provisioner));
      assert(customWorker.provisioner.value.provider === "boxd");
      assert.deepStrictEqual(customWorker.provisioner.value.region, Option.some("eu-own-1"));
      assert.deepStrictEqual(
        customWorker.provisioner.value.endpoint,
        Option.some("https://boxd.example.com:9443"),
      );
      assert.deepStrictEqual(customWorker.provisioner.value.size, Option.some("1x32"));
      for (const config of [parsed, custom]) {
        const encoded = yield* Schema.encodeEffect(UsineConfig)(config);
        const decoded = yield* Schema.decodeEffect(UsineConfig)(encoded);
        assert.deepStrictEqual(decoded, config);
      }
      for (const endpoint of [
        "http://127.0.0.1:9443",
        "http://localhost:9443",
        "http://[::1]:9443",
        "https://[::1]:9443",
        "https://boxd.sh",
        "https://boxd.example.com:65535",
      ]) {
        const accepted = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          yaml + `      endpoint: ${endpoint}\n`,
        );
        const acceptedWorker = accepted.workers[0];
        assert(acceptedWorker?.kind === "ssh" && Option.isSome(acceptedWorker.provisioner));
        assert(acceptedWorker.provisioner.value.provider === "boxd");
        assert.deepStrictEqual(acceptedWorker.provisioner.value.endpoint, Option.some(endpoint));
      }
      for (const invalid of [
        yaml + "      size: small\n",
        yaml + "      size: 0x4\n",
        yaml + "      size: 2x0\n",
        yaml + "      size: 02x8\n",
        yaml + "      size: 2X8\n",
        yaml + "      size: 2x8.5\n",
        yaml + "      region: FRA\n",
        yaml + '      region: ""\n',
        yaml + "      endpoint: boxd.example.com:9443\n",
        yaml + "      endpoint: https://boxd.example.com:9443/api\n",
        yaml + "      endpoint: https://boxd.example.com:9443/\n",
        yaml + "      endpoint: ftp://boxd.example.com\n",
        yaml + "      endpoint: HTTPS://boxd.example.com:9443\n",
        yaml + "      endpoint: https://Boxd.example.com:9443\n",
        yaml + "      endpoint: https://user@boxd.example.com\n",
        // Plain HTTP would carry the API key in clear text off the host.
        yaml + "      endpoint: http://boxd.example.com:9443\n",
        yaml + "      endpoint: http://10.0.0.5:9443\n",
        yaml + "      endpoint: https://boxd.example.com:99999\n",
        yaml + "      endpoint: https://boxd.example.com:0\n",
        yaml + "      endpoint: https://[:::]:9443\n",
        yaml.replace("snapshot: usine-attempt", "snapshot: Bad_Name"),
        yaml.replace("      snapshot: usine-attempt\n", ""),
        yaml +
          "    gateway: { domain: gw.test, destination: gateway, admin_token_env: GW_TOKEN }\n",
        yaml +
          "      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }\n",
      ]) {
        const result = yield* parser
          .parseUsineYaml(InstancePath.make("usine.yaml"), invalid)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
      }
      // Releases before boxd's single-use machines accepted reuse; a boxd worker ignores it.
      const reused = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        yaml + "      reuse: { attempts: 5, max_age: 2h }\n",
      );
      const reusedWorker = reused.workers[0];
      assert(reusedWorker?.kind === "ssh" && Option.isSome(reusedWorker.provisioner));
      assert(reusedWorker.provisioner.value.provider === "boxd");
      assert.isTrue(Option.isSome(reusedWorker.provisioner.value.reuse));
      // Releases before boxd's Exec transport required identity_file; a boxd worker ignores it.
      const withKey = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        yaml.replace("    root:", "    identity_file: ~/.ssh/usine_worker\n    root:"),
      );
      const keyed = withKey.workers[0];
      assert(keyed?.kind === "ssh");
      assert.deepStrictEqual(keyed.identityFile, Option.some("~/.ssh/usine_worker"));
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("decodes a boxd egress allowlist and refuses lists that bypass the gateway", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (egress: ReadonlyArray<string>, llmProviders = "[]") =>
        parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          `version: 1
repos: []
workers:
  - name: boxd-pool
    kind: ssh
    root: /home/boxd/.usine
    gateway: { domain: gw.test, destination: gateway, admin_token_env: GW_TOKEN, llm_providers: ${llmProviders} }
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }
${egress.join("\n")}
`,
        );
      const egressOf = (config: UsineConfig): ReadonlyArray<string> | null => {
        const worker = config.workers[0];
        assert(worker?.kind === "ssh" && Option.isSome(worker.provisioner));
        assert(worker.provisioner.value.provider === "boxd");
        return Option.getOrNull(worker.provisioner.value.egress);
      };
      const unrestricted = yield* parse([]);
      assert.isNull(egressOf(unrestricted));
      const allowed = yield* parse([
        "      egress: ['*.tailscale.com', registry.npmjs.org, 203.0.113.7, 198.51.100.0/24, platform.claude.com]",
      ]);
      assert.deepStrictEqual(egressOf(allowed), [
        "*.tailscale.com",
        "registry.npmjs.org",
        "203.0.113.7",
        "198.51.100.0/24",
        "platform.claude.com",
      ]);
      const encoded = yield* Schema.encodeEffect(UsineConfig)(allowed);
      const roundTripped = yield* Schema.decodeEffect(UsineConfig)(encoded);
      assert.deepStrictEqual(roundTripped, allowed);

      const refusals: ReadonlyArray<readonly [string, string, string]> = [
        ["[registry.npmjs.org]", "[]", "without *.tailscale.com"],
        ["['*.tailscale.com', '*.github.com']", "[]", "admitting github.com"],
        ["['*.tailscale.com', api.github.com]", "[]", "admitting api.github.com"],
        [
          "['*.tailscale.com', platform.claude.com]",
          "[anthropic-messages]",
          "admitting platform.claude.com, which the gateway serves at llm.gw.test",
        ],
        ["['*.tailscale.com', '*.openai.com']", "[openai]", "admitting auth.openai.com"],
        [
          "['*.tailscale.com', api.openai.com]",
          "[openai-responses]",
          "admitting api.openai.com, which the gateway serves at llm.gw.test",
        ],
      ];
      for (const [egress, llmProviders, expected] of refusals) {
        const failure = yield* parse([`      egress: ${egress}`], llmProviders).pipe(Effect.flip);
        assert.include(failure.message, expected);
      }
      const invalid: ReadonlyArray<readonly [string, string]> = [
        ["", "Expected at least one entry"],
        ["none", "Expected none as the only entry"],
        ["registry.npmjs.org, registry.npmjs.org", "Expected an array with unique items"],
        ["Registry.npmjs.org", "Expected a lowercase host name"],
        ["localhost", "Expected a lowercase host name"],
        ["300.1.1.1", "Expected a lowercase host name"],
        ["198.51.100.0/33", "Expected a lowercase host name"],
        ["'https://registry.npmjs.org'", "Expected a lowercase host name"],
        ["'registry.npmjs.org:443'", "Expected a lowercase host name"],
        ["'*.*.tailscale.com'", "*.*.tailscale.com is an invalid wildcard"],
        ["'npm*.org'", "npm*.org is an invalid wildcard"],
        ["10.0.0.0/8", "10.0.0.0/8 overlaps the reserved range 10.0.0.0/8"],
        ["127.0.0.1", "127.0.0.1 overlaps the reserved range 127.0.0.0/8"],
        ["100.64.0.2", "100.64.0.2 overlaps the reserved range 100.64.0.0/10"],
        ["100.0.0.0/8", "100.0.0.0/8 overlaps the reserved range 100.64.0.0/10"],
        ["0.0.0.0/0", "0.0.0.0/0 overlaps the reserved range 0.0.0.0/8"],
        ["172.20.1.1", "172.20.1.1 overlaps the reserved range 172.16.0.0/12"],
        ["192.168.1.0/24", "192.168.1.0/24 overlaps the reserved range 192.168.0.0/16"],
        ["169.254.169.254", "169.254.169.254 overlaps the reserved range 169.254.0.0/16"],
        ["224.0.0.1", "224.0.0.1 overlaps the reserved range 224.0.0.0/4"],
        ["255.255.255.255", "255.255.255.255 overlaps the reserved range 240.0.0.0/4"],
        ["198.51.100.7/24", "198.51.100.7/24 has host bits set; did you mean 198.51.100.0/24?"],
        ["1.2.3.0/7", "1.2.3.0/7 has host bits set; did you mean 0.0.0.0/7?"],
        ["32.0.0.0/3", "32.0.0.0/3 is wider than /8"],
      ];
      for (const [entries, expected] of invalid) {
        const egress = `['*.tailscale.com'${entries === "" ? "" : `, ${entries}`}]`;
        const failure = yield* parse([`      egress: ${entries === "" ? "[]" : egress}`]).pipe(
          Effect.flip,
        );
        assert.include(failure.message, expected, entries);
      }
      const wide = yield* parse(["      egress: ['*.tailscale.com', 32.0.0.0/8, 203.0.113.0/24]"]);
      assert.deepStrictEqual(egressOf(wide), ["*.tailscale.com", "32.0.0.0/8", "203.0.113.0/24"]);

      const direct = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        `version: 1
repos: []
workers:
  - name: boxd-direct
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      api_keys:
        anthropic: USINE_ANTHROPIC_API_KEY
      egress: [api.anthropic.com, github.com, registry.npmjs.org]
`,
      );
      assert.deepStrictEqual(egressOf(direct), [
        "api.anthropic.com",
        "github.com",
        "registry.npmjs.org",
      ]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("parses a provisioned ssh Worker's Hetzner and Boat settings with their defaults", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (workers: ReadonlyArray<string>) =>
        parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["version: 1", "repos: []", "workers:", ...workers].join("\n"),
        );
      const gateway = [
        "    gateway:",
        "      domain: gw.internal",
        "      destination: usine-gateway",
        "      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN",
        "      llm_providers: [anthropic-messages]",
      ];
      const hetzner = [
        "  - name: hetzner-pool",
        "    kind: ssh",
        "    root: /home/usine/.usine",
        "    identity_file: ~/.ssh/usine_worker",
        "    max_concurrent_attempts: 4",
        ...gateway,
        "    provisioner:",
        "      provider: hetzner",
        "      token_env: HCLOUD_TOKEN",
        "      server_type: cx33",
        "      location: nbg1",
        "      image: usine-worker-claude-2.1.308-codex-0.159.2",
        "      network: usine-gateway",
        "      ssh_key: usine-orchestrator",
      ];
      const [pool] = (yield* parse(hetzner)).workers;
      expect(pool?.kind).toBe("ssh");
      if (pool?.kind !== "ssh") return;
      expect(Option.isNone(pool.destination)).toBe(true);
      expect(pool.maxConcurrentAttempts).toBe(4);
      const provisioner = Option.getOrNull(pool.provisioner);
      expect(provisioner?.provider).toBe("hetzner");
      if (provisioner?.provider !== "hetzner") return;
      expect({
        tokenEnv: provisioner.tokenEnv,
        serverType: provisioner.serverType,
        location: provisioner.location,
        image: provisioner.image,
        network: Option.getOrNull(provisioner.network),
        sshKey: provisioner.sshKey,
        sshUser: provisioner.sshUser,
        labels: provisioner.labels,
        apiKeys: provisioner.apiKeys,
      }).toEqual({
        tokenEnv: "HCLOUD_TOKEN",
        serverType: "cx33",
        location: "nbg1",
        image: "usine-worker-claude-2.1.308-codex-0.159.2",
        network: "usine-gateway",
        sshKey: "usine-orchestrator",
        sshUser: "usine",
        labels: {},
        apiKeys: {},
      });
      expect({ ...provisioner.timings }).toEqual({
        sshWait: 600,
        creationBackoffMin: 30,
        creationBackoffMax: 600,
        machineCheckInterval: 86400,
      });
      expect(Option.isNone(provisioner.reuse)).toBe(true);
      const reused = yield* parse([...hetzner, "      reuse: { attempts: 5, max_age: 2h }"]);
      const reusedWorker = reused.workers[0];
      assert(reusedWorker?.kind === "ssh" && Option.isSome(reusedWorker.provisioner));
      const reuse = reusedWorker.provisioner.value.reuse;
      assert(Option.isSome(reuse));
      expect(reuse.value.attempts).toBe(5);
      expect(reuse.value.maxAgeMillis).toBe(7_200_000);
      for (const invalid of [
        "{ attempts: 0, max_age: 2h }",
        "{ attempts: 1.5, max_age: 2h }",
        "{ attempts: 5, max_age: 0h }",
        "{ attempts: 5, max_age: forever }",
        "{ attempts: 5, max_age: 25d }",
        "{ attempts: 5, max_age: 2h, extra: true }",
      ]) {
        const decodedValue4 = yield* parse([...hetzner, `      reuse: ${invalid}`]).pipe(
          Effect.flip,
        );
        expect(decodedValue4._tag).toBe("ConfigFileError");
      }
      const customized = yield* parse([
        ...hetzner,
        "      timings: { ssh_wait: 90, creation_backoff_min: 5, creation_backoff_max: 20, machine_check_interval: 3600 }",
      ]);
      const custom = customized.workers[0];
      if (custom?.kind === "ssh" && Option.isSome(custom.provisioner)) {
        expect({ ...custom.provisioner.value.timings }).toEqual({
          sshWait: 90,
          creationBackoffMin: 5,
          creationBackoffMax: 20,
          machineCheckInterval: 3600,
        });
      }
      for (const timings of [
        "{ ssh_wait: 0 }",
        "{ machine_check_interval: -1 }",
        "{ ssh_wait: 1.5 }",
        "{ creation_backoff_min: 20, creation_backoff_max: 5 }",
        "{ ssh_wait: 2147484 }",
        "{ ssh_wiat: 20 }",
      ]) {
        const failure = yield* parse([...hetzner, `      timings: ${timings}`]).pipe(Effect.flip);
        expect(failure._tag).toBe("ConfigFileError");
      }
      const labeled = yield* parse([
        ...hetzner,
        "      ssh_user: worker",
        "      labels: { team: platform, cost-centre: ci }",
      ]);
      const labeledProvisioner =
        labeled.workers[0]?.kind === "ssh" ? labeled.workers[0].provisioner : Option.none();
      expect(
        Option.map(labeledProvisioner, (settings) =>
          settings.provider === "hetzner" ? [settings.sshUser, settings.labels] : [],
        ),
      ).toEqual(Option.some(["worker", { team: "platform", "cost-centre": "ci" }]));

      const boat = [
        "  - name: boat-pool",
        "    kind: ssh",
        "    root: /home/user/.usine",
        "    identity_file: ~/.ssh/usine_boat",
        "    provisioner:",
        "      provider: boat",
        "      token_env: BOAT_API_KEY",
        "      api_keys:",
        "        anthropic: USINE_ANTHROPIC_API_KEY",
      ];
      const [sandboxes] = (yield* parse(boat)).workers;
      const boatProvisioner =
        sandboxes?.kind === "ssh" ? Option.getOrNull(sandboxes.provisioner) : null;
      expect(boatProvisioner?.provider).toBe("boat");
      if (boatProvisioner?.provider !== "boat") return;
      expect(boatProvisioner.size).toBe("default");
      expect(boatProvisioner.apiKeys).toEqual({ anthropic: "USINE_ANTHROPIC_API_KEY" });
      const [codex] = (yield* parse([...boat, "        openai: USINE_OPENAI_API_KEY"])).workers;
      expect(
        codex?.kind === "ssh" && Option.map(codex.provisioner, (settings) => settings.apiKeys),
      ).toEqual(
        Option.some({ anthropic: "USINE_ANTHROPIC_API_KEY", openai: "USINE_OPENAI_API_KEY" }),
      );
      const unknown = yield* Effect.flip(parse([...boat, "        google: USINE_GOOGLE_API_KEY"]));
      expect(String(unknown)).toContain("google");
      const large = (yield* parse([...boat, "      size: large"])).workers[0];
      expect(
        large?.kind === "ssh" &&
          Option.map(large.provisioner, (settings) =>
            settings.provider === "boat" ? settings.size : "",
          ),
      ).toEqual(Option.some("large"));

      const tailnet = [
        "      snapshot: usine-attempt",
        "      tailnet:",
        "        gateway_address: 100.64.0.2",
        "        client_id_env: TAILSCALE_CLIENT_ID",
        "        client_secret_env: TAILSCALE_CLIENT_SECRET",
      ];
      const configured = (yield* parse([...boat, ...tailnet, ...gateway])).workers[0];
      expect(configured?.kind === "ssh" && Option.isSome(configured.gateway)).toBe(true);
      for (const invalid of [
        [...boat, ...tailnet],
        [...boat, ...tailnet.filter((line) => !line.includes("snapshot:")), ...gateway],
        [...boat, ...tailnet.map((line) => line.replace("100.64.0.2", "203.0.113.2")), ...gateway],
        [...boat, "      snapshot: latest"],
        [...boat, "      snapshot: Bad_Name"],
      ]) {
        const parsedResult = yield* parse(invalid).pipe(Effect.result);
        expect(Result.isFailure(parsedResult)).toBe(true);
      }

      for (const [workers, message] of [
        [
          [...hetzner, "    destination: usine@203.0.113.7"],
          "sets both destination and provisioner",
        ],
        [[...hetzner, "    port: 2222"], "takes from its provider"],
        [
          hetzner.filter((line) => !line.includes("network:")),
          "needs the gateway's private network",
        ],
        [[...boat, ...gateway], "needs provisioner.tailnet and provisioner.snapshot"],
        [boat.filter((line) => !line.includes("identity_file")), "needs identity_file"],
        [[...hetzner, "      labels: { usine-attempt: x }"], "usine sets itself"],
        [[...hetzner, "      labels: { team: has space }"], "Hetzner label value"],
        [
          hetzner.map((line) => (line.includes("server_type:") ? "      server_type: CX33" : line)),
          "Hetzner server type",
        ],
        [[...boat, "      size: huge"], ""],
        [[...boat, "      region: fsn1"], ""],
        [boat.map((line) => line.replace("anthropic:", "gemini:")), ""],
        [hetzner.slice(0, -1), ""],
      ] as const) {
        const parsed = yield* parse(workers).pipe(Effect.result);
        expect(Result.isFailure(parsed), workers.join("\n")).toBe(true);
        if (Result.isSuccess(parsed)) continue;
        expect(parsed.failure.stage).toBe("schema");
        expect(parsed.failure.message).toContain(message);
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("parses each project's declared labels and rejects invalid label declarations", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const usineYaml = (alpha: string, beta = "[{ name: ready-for-agent, color: D73A4A }]") =>
        [
          "version: 2",
          "repos: [{ name: acme/one }, { name: acme/two }]",
          "projects:",
          "  - id: alpha",
          "    name: Alpha",
          "    repositories: [acme/one]",
          `    labels: ${alpha}`,
          "  - id: beta",
          "    name: Beta",
          "    repositories: [acme/two]",
          `    labels: ${beta}`,
        ].join("\n");
      const configured = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        usineYaml(
          "[{ name: ready-for-agent, color: A2EEEF, description: Ready for an agent to claim }, { name: ready-for-review }]",
        ),
      );

      // Two projects declare the same name with different colors.
      const [alpha, beta] = configured.projects;
      expect(alpha?.labels.map(({ name }) => name)).toEqual([
        "ready-for-agent",
        "ready-for-review",
      ]);
      expect(Option.getOrNull(alpha?.labels[0]?.color ?? Option.none())).toBe("A2EEEF");
      expect(Option.getOrNull(alpha?.labels[0]?.description ?? Option.none())).toBe(
        "Ready for an agent to claim",
      );
      expect(Option.isNone(alpha?.labels[1]?.color ?? Option.none())).toBe(true);
      expect(Option.getOrNull(beta?.labels[0]?.color ?? Option.none())).toBe("D73A4A");

      for (const labels of [
        "[{ name: '   ' }]",
        "[{ name: ' ready ' }]",
        `[{ name: ${"x".repeat(51)} }]`,
        "[{ name: ready, color: '#a2eeef' }]",
        "[{ name: ready, colour: a2eeef }]",
        `[{ name: ready, description: ${"x".repeat(101)} }]`,
      ]) {
        const failure = yield* parser
          .parseUsineYaml(InstancePath.make("usine.yaml"), usineYaml(labels))
          .pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
      }
      const duplicate = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          usineYaml("[{ name: Ready }, { name: ready }]"),
        )
        .pipe(Effect.flip);
      expect(duplicate.message).toContain("unique GitHub label names");
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects labels declared for the whole instance and says where they go", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      for (const [version, message] of [
        [1, VERSION_1_LABELS_MESSAGE],
        [2, INSTANCE_LABELS_MESSAGE],
      ] as const) {
        const failure = yield* parser
          .parseUsineYaml(
            InstancePath.make("usine.yaml"),
            `version: ${version}\nlabels: [{ name: ready }]\nrepos: []\n`,
          )
          .pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
        expect(failure.message).toBe(message);
        expect(failure.details?.map(({ path }) => path)).toEqual([["labels"]]);
        // An empty list, which earlier versions exported, declares nothing.
        const empty = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          `version: ${version}\nlabels: []\nrepos: []\n`,
        );
        expect(empty.repos).toEqual([]);
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects repository names and lane labels that differ only in case", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const registry = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          "version: 1\nrepos: [{ name: Acme/Widgets }, { name: acme/widgets }]\n",
        )
        .pipe(Effect.flip);
      expect(registry.stage).toBe("schema");
      expect(registry.message).toContain("unique repository names, ignoring case");

      const lanes = yield* parser
        .parseUsineYaml(
          InstancePath.make("usine.yaml"),
          [
            "version: 1",
            "repos:",
            "  - name: acme/widgets",
            "    lanes:",
            "      - name: Ready",
            "        sources: [{ label: Ready }]",
            "      - name: Also ready",
            "        sources: [{ label: ready }]",
          ].join("\n"),
        )
        .pipe(Effect.flip);
      expect(lanes.stage).toBe("schema");
      expect(lanes.message).toContain("each lane source in only one lane");

      const selector = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/widgets.md"),
          "---\ntrigger:\n  on: github.issue\n  if: 'true'\nselector:\n  repos: [Acme/Widgets, acme/widgets]\nstep: implement\nagent: developer\n---\nWork on the Item.",
        )
        .pipe(Effect.flip);
      expect(selector.stage).toBe("schema");
      expect(selector.message).toContain("unique repository names, ignoring case");
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect(
    "warns when a Lane, label-related trigger literal, or changed label is undeclared",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          [
            "version: 2",
            "repos: [{ name: basaltbytes/usine }, { name: basaltbytes/other }]",
            "projects:",
            "  - id: alpha",
            "    name: Alpha",
            "    repositories: [basaltbytes/usine]",
            "    labels: [{ name: declared }]",
            "    lanes:",
            "      - name: Ready",
            "        sources: [{ label: missing-lane }, { label: Declared }]",
            "  - id: beta",
            "    name: Beta",
            "    repositories: [basaltbytes/other]",
            "    labels: [{ name: missing-lane }, { name: missing-trigger }]",
            "    lanes:",
            "      - name: Ready",
            "        sources: [{ label: missing-lane }, { label: declared }]",
          ].join("\n"),
        );
        const loop = yield* parser.parseLoopFile(
          InstancePath.make("projects/alpha/loops/watch-label.md"),
          [
            "---",
            "trigger:",
            "  on: github.issue",
            "  if: item.labels.nodes.exists(label, label.name == 'missing-trigger' && item.state == 'OPEN')",
            "agent: developer",
            "---",
            "Handle it.",
          ].join("\n"),
        );
        const chainedMacroLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/alpha/loops/watch-chained-label.md"),
          [
            "---",
            "trigger:",
            "  on: github.issue",
            "  if: item.labels.nodes.map(label, label.name).exists(name, name == 'missing-chained-trigger')",
            "agent: developer",
            "---",
            "Handle it.",
          ].join("\n"),
        );

        const conditionalLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/alpha/loops/watch-conditional-label.md"),
          [
            "---",
            "trigger:",
            "  on: github.issue",
            "  if: \"item.labels.nodes.exists(label, label.name == (item.state == 'OPEN' ? 'declared' : 'missing-conditional-trigger'))\"",
            "agent: developer",
            "---",
            "Handle it.",
          ].join("\n"),
        );

        const outcomeLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/alpha/loops/review.md"),
          [
            "---",
            "trigger:",
            "  on: github.pr",
            "  if: 'true'",
            "agent: developer",
            "labels:",
            "  on_start:",
            "    add: [Declared, review-in-progress]",
            "  on_blocked:",
            "    remove: [review-in-progress]",
            "  outcomes:",
            "    passed:",
            "      when: The review has no blocking finding.",
            "      add: [Declared, review-pased]",
            "---",
            "Review it.",
          ].join("\n"),
        );

        const declaredLabelsLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/alpha/loops/watch-declared-labels.md"),
          [
            "---",
            "trigger:",
            "  on: github.pr",
            "  label: [DECLARED, missing-required]",
            "  without: [missing-excluded]",
            "  if: \"item.labels.nodes.exists(label, label.name == 'Missing-Required')\"",
            "agent: developer",
            "---",
            "Handle it.",
          ].join("\n"),
        );

        // The same loop in project beta, which declares another set of labels.
        const otherLoop = LoopFile.make({
          ...loop,
          name: LoopName.make("beta/watch-label"),
        });
        const outsideLoop = LoopFile.make({
          ...loop,
          name: LoopName.make("watch-label"),
        });
        const elsewhere = yield* parser.configWarnings(config, [otherLoop, outsideLoop]);
        expect(elsewhere).toEqual([
          expect.objectContaining({
            _tag: "UndeclaredLaneLabelWarning",
            repository: "basaltbytes/usine",
            label: "missing-lane",
          }),
          expect.objectContaining({
            _tag: "UndeclaredLaneLabelWarning",
            repository: "basaltbytes/other",
            label: "declared",
          }),
          // A loop in no project has no declared labels.
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "watch-label",
            label: "missing-trigger",
          }),
        ]);

        const warnings = (yield* parser.configWarnings(config, [
          loop,
          chainedMacroLoop,
          conditionalLoop,
          declaredLabelsLoop,
          outcomeLoop,
        ])).filter(
          (warning) =>
            warning._tag !== "UndeclaredLaneLabelWarning" ||
            warning.repository === "basaltbytes/usine",
        );
        expect(warnings).toEqual([
          expect.objectContaining({
            _tag: "UndeclaredLaneLabelWarning",
            repository: "basaltbytes/usine",
            lane: "Ready",
            label: "missing-lane",
          }),
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "alpha/watch-label",
            label: "missing-trigger",
          }),
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "alpha/watch-chained-label",
            label: "missing-chained-trigger",
          }),
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "alpha/watch-conditional-label",
            label: "missing-conditional-trigger",
          }),
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "alpha/watch-declared-labels",
            label: "missing-required",
          }),
          expect.objectContaining({
            _tag: "UndeclaredTriggerLabelWarning",
            loop: "alpha/watch-declared-labels",
            label: "missing-excluded",
          }),
          expect.objectContaining({
            _tag: "UndeclaredLabelChangeWarning",
            loop: "alpha/review",
            label: "review-in-progress",
          }),
          expect.objectContaining({
            _tag: "UndeclaredLabelChangeWarning",
            loop: "alpha/review",
            label: "review-pased",
          }),
        ]);
        expect(warnings.some((warning) => warning.label === "OPEN")).toBe(false);
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("ignores the removed coordinator and parent keys in usine.yaml and agent files", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\nrepos: []\nsettings:\n  ci_poll_interval: 30\n  coordinator: session\n  parent_model: openai-codex/gpt-5.6-terra\n  parent_effort: low\n",
      );
      expect(config.settings.ciPollInterval).toBe(30);

      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/developer.md"),
        "---\nharness: codex\nmodel: gpt-5.6-sol\neffort: xhigh\ncoordinator: session\nparent_model: openai-codex/gpt-5.6-terra\nparent_effort: low\ndecision:\n  model: gpt-5.6-terra\n  effort: low\n---\nPersona body.",
      );
      expect(agent.agent.brain.model).toBe("gpt-5.6-sol");
      expect(Option.map(agent.decision, ({ model }) => model)).toEqual(
        Option.some("gpt-5.6-terra"),
      );

      const unknownHarness = yield* parser
        .parseAgentFile(
          InstancePath.make("agents/developer.md"),
          "---\nharness: new-harness\nmodel: model\neffort: high\n---\nPersona body.",
        )
        .pipe(Effect.flip);
      expect(unknownHarness.stage).toBe("schema");
      expect(unknownHarness.message).toContain('Unknown harness "new-harness"');
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("round-trips named outcomes and rejects malformed ones", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/review-pr.md");
      const parse = (field: string) =>
        parser.parseLoopFile(
          file,
          `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: reviewer\n${field}---\nReview the Item.`,
        );
      const configured = yield* parse(
        [
          "labels:",
          "  on_start:",
          "    remove: [ready-for-review]",
          "  outcomes:",
          "    passed:",
          "      when: You posted the review and it has no blocking finding.",
          "      add: [ready-to-merge]",
          "      remove: [agent-review-findings]",
          "    findings:",
          "      when: You posted a review with at least one blocking finding.",
          "      add: [agent-review-findings]",
          "    head-moved:",
          "      when: The pull request's head is no longer the commit you were asked to review.",
          "      add: [ready-for-review]",
          "",
        ].join("\n"),
      );
      assert(Option.isSome(configured.labels));
      const outcomes = configured.labels.value.outcomes;
      assert(Option.isSome(outcomes));
      expect(Object.keys(outcomes.value)).toEqual(["passed", "findings", "head-moved"]);
      expect(outcomes.value["passed"]).toEqual(
        LoopOutcome.make({
          when: "You posted the review and it has no blocking finding.",
          add: [GitHubLabelName.make("ready-to-merge")],
          remove: [GitHubLabelName.make("agent-review-findings")],
        }),
      );
      expect(outcomes.value["findings"]?.remove).toEqual([]);
      expect(declaredLabelNames(configured.labels)).toEqual([
        "ready-for-review",
        "ready-to-merge",
        "agent-review-findings",
      ]);
      const formatted = formatLoop(configured);
      expect(formatted).toContain("outcomes:");
      expect(formatted).toContain("head-moved:");
      expect((yield* parser.parseLoopFile(file, formatted)).labels).toEqual(configured.labels);
      // An outcome can change no label.
      const quiet = yield* parse("labels:\n  outcomes:\n    done:\n      when: Done.\n");
      expect(
        Option.flatMap(quiet.labels, (labels) => labels.outcomes).pipe(
          Option.map((declared) => declared["done"]?.add),
        ),
      ).toEqual(Option.some([]));

      for (const [field, message, path] of [
        [
          "labels:\n  outcomes:\n    Passed:\n      when: Passed.\n",
          "kebab-case outcome name",
          ["labels", "outcomes", "Passed"],
        ],
        [
          "labels:\n  outcomes:\n    passed:\n      add: [a]\n",
          "Missing key",
          ["labels", "outcomes", "passed", "when"],
        ],
        [
          "labels:\n  outcomes:\n    passed:\n      when: Passed.\n      add: [a]\n      remove: [A]\n",
          'not both; "A" is in both',
          ["labels", "outcomes", "passed", "remove"],
        ],
        ["labels:\n  outcomes: {}\n", "at least one outcome", ["labels", "outcomes"]],
      ] as const) {
        const failure = yield* parse(field).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
        expect(failure.message).toContain(message);
        expect(failure.details?.map(({ path }) => path)).toContainEqual(path);
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect(
    "rejects outcome_labels in YAML and JSON with a message that names labels.outcomes",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const file = InstancePath.make("loops/review.md");
        const source = (field: string) =>
          `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: developer\n${field}---\nReview it.`;
        const authored = yield* parser
          .parseLoopFile(file, source("outcome_labels: [passed]\n"))
          .pipe(Effect.flip);
        expect(authored.stage).toBe("schema");
        expect(authored.message).toBe(RETIRED_OUTCOME_LABELS_MESSAGE);
        expect(authored.message).toContain("labels.outcomes");
        expect(authored.details?.map(({ path }) => path)).toEqual([["outcome_labels"]]);
        const draft = yield* parser.checkLoopDraft(
          file,
          { text: source("outcome_labels: [passed]\n") },
          Option.none(),
        );
        expect(draft.problems.map(({ message }) => message)).toEqual([
          RETIRED_OUTCOME_LABELS_MESSAGE,
        ]);

        const valid = yield* parser.parseLoopFile(file, source(""));
        const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(valid).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        );
        const checked = yield* parser.checkLoopDraft(
          file,
          { value: { ...json, outcomeLabels: ["passed"] } },
          Option.none(),
        );
        expect(checked.problems.map(({ message }) => message)).toEqual([
          RETIRED_OUTCOME_LABELS_MESSAGE,
        ]);
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("accepts the empty outcome_labels that earlier versions exported and stored", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/review.md");
      const source = (field: string) =>
        `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: developer\n${field}---\nReview it.`;
      const valid = yield* parser.parseLoopFile(file, source(""));
      const exported = yield* parser.parseLoopFile(file, source("outcome_labels: []\n"));
      expect(exported).toEqual(valid);
      const draft = yield* parser.checkLoopDraft(
        file,
        { text: source("outcome_labels: []\n") },
        Option.none(),
      );
      expect(draft.problems).toEqual([]);

      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(valid).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        { value: { ...json, outcomeLabels: [] } },
        Option.none(),
      );
      expect(checked.problems).toEqual([]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects named outcomes on a schedule loop", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const authored = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/nightly.md"),
          `---\ntrigger:\n  on: schedule\n  cron: "0 3 * * *"\n  if: 'true'\nagent: developer\nlabels:\n  outcomes:\n    passed:\n      when: Passed.\n---\nCheck the build.`,
        )
        .pipe(Effect.flip);
      expect(authored.message).toContain("no label changes on a schedule loop");
      expect(authored.details?.map(({ path }) => path)).toContainEqual(["labels"]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("reads trigger labels as one name or a list and writes them back", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/review.md");
      const parse = (trigger: string) =>
        parser.parseLoopFile(file, `---\ntrigger:\n${trigger}agent: reviewer\n---\nReview it.`);

      const single = yield* parse("  on: github.pr\n  label: ready-for-review\n");
      assert(single.trigger.on === "github.pr");
      expect(single.trigger.label).toEqual(["ready-for-review"]);
      expect(single.trigger.without).toEqual([]);
      expect(Option.isNone(triggerCondition(single.trigger))).toBe(true);
      expect(formatLoop(single)).toContain("  label: ready-for-review\n");
      expect(formatLoop(single)).not.toContain("without");
      expect(formatLoop(single)).not.toContain("if:");

      const listed = yield* parse(
        "  on: github.issue\n  label: [a, b]\n  without: [review-passed, ready-to-merge]\n  if: 'true'\n",
      );
      assert(listed.trigger.on === "github.issue");
      expect(listed.trigger.label).toEqual(["a", "b"]);
      expect(listed.trigger.without).toEqual(["review-passed", "ready-to-merge"]);
      const reparsed = yield* parser.parseLoopFile(file, formatLoop(listed));
      expect(reparsed.trigger).toEqual(listed.trigger);

      const encodedTrigger = (loop: LoopFile) =>
        Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ trigger: Schema.Json }))),
          Effect.map(({ trigger }) => trigger),
        );
      const labelOnly = yield* encodedTrigger(single);
      expect(labelOnly).toEqual({ on: "github.pr", label: ["ready-for-review"] });
      const conditionLoop = yield* parse("  on: github.issue\n  if: 'true'\n");
      const conditionOnly = yield* encodedTrigger(conditionLoop);
      expect(conditionOnly).toEqual({ on: "github.issue", if: "true" });
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects trigger labels that can't select an item, with their field path", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/review.md");
      const parse = (trigger: string) =>
        parser.parseLoopFile(file, `---\ntrigger:\n${trigger}agent: reviewer\n---\nReview it.`);
      const paths = (failure: ConfigFileError) => failure.details?.map(({ path }) => path);

      const neither = yield* parse("  on: github.pr\n").pipe(Effect.flip);
      expect(neither.stage).toBe("schema");
      expect(paths(neither)).toContainEqual(["trigger", "if"]);
      expect(neither.message).toContain("Expected an `if` condition or a `label`");
      const emptyLabel = yield* parse("  on: github.pr\n  label: []\n").pipe(Effect.flip);
      expect(paths(emptyLabel)).toContainEqual(["trigger", "if"]);
      // `without` alone would select every item without those labels, open or closed.
      const withoutOnly = yield* parse("  on: github.issue\n  without: [a]\n").pipe(Effect.flip);
      expect(paths(withoutOnly)).toContainEqual(["trigger", "if"]);

      const both = yield* parse("  on: github.issue\n  label: [a, b]\n  without: [c, B]\n").pipe(
        Effect.flip,
      );
      expect(paths(both)).toContainEqual(["trigger", "without", 1]);
      expect(both.message).toContain("Expected `B` in only one of `label` and `without`");
      const bothUpperLabel = yield* parse(
        "  on: github.issue\n  label: [A]\n  without: [a]\n",
      ).pipe(Effect.flip);
      expect(paths(bothUpperLabel)).toContainEqual(["trigger", "without", 0]);

      const schedule = yield* parse(
        "  on: schedule\n  cron: '0 9 * * *'\n  if: 'true'\n  label: a\n",
      ).pipe(Effect.flip);
      expect(schedule.stage).toBe("schema");
      expect(paths(schedule)).toContainEqual(["trigger", "label"]);
      const scheduleWithout = yield* parse(
        "  on: schedule\n  cron: '0 9 * * *'\n  if: 'true'\n  without: [a]\n",
      ).pipe(Effect.flip);
      expect(paths(scheduleWithout)).toContainEqual(["trigger", "without"]);

      for (const [trigger, message] of [
        ["  on: github.pr\n  label: [a, A]\n", "unique GitHub label names, ignoring case"],
        ["  on: github.pr\n  label: ' a '\n", "GitHub label name without surrounding whitespace"],
        [
          `  on: github.pr\n  without: [${"x".repeat(51)}]\n  if: 'true'\n`,
          "at most 50 characters",
        ],
      ] as const) {
        expect((yield* parse(trigger).pipe(Effect.flip)).message).toContain(message);
      }

      const valid = yield* parse("  on: github.pr\n  label: a\n");
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(valid).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        { value: { ...json, trigger: { on: "github.pr", label: ["a"], without: ["A"] } } },
        Option.none(),
      );
      expect(Option.isNone(checked.loop)).toBe(true);
      expect(checked.problems.flatMap((problem) => paths(problem) ?? [])).toContainEqual([
        "trigger",
        "without",
        0,
      ]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it("matches trigger labels ignoring case", () => {
    const trigger = (label: ReadonlyArray<string>, without: ReadonlyArray<string>) =>
      Trigger.make({
        on: StreamName.make("github.issue"),
        if: Source.make("true"),
        label: label.map((name) => GitHubLabelName.make(name)),
        without: without.map((name) => GitHubLabelName.make(name)),
      });
    expect(triggerLabelMatch(trigger(["a"], []), ["a"])).toBe("matched");
    expect(triggerLabelMatch(trigger(["a"], []), ["b"])).toBe("missing-label");
    expect(triggerLabelMatch(trigger(["a"], []), [])).toBe("missing-label");
    expect(triggerLabelMatch(trigger(["a", "b"], []), ["b"])).toBe("matched");
    expect(triggerLabelMatch(trigger(["a"], ["c"]), ["a", "c"])).toBe("excluded-label");
    expect(triggerLabelMatch(trigger(["a"], ["c"]), ["a", "d"])).toBe("matched");
    expect(triggerLabelMatch(trigger([], ["c"]), [])).toBe("matched");
    // Upper case on the trigger's side.
    expect(triggerLabelMatch(trigger(["A"], []), ["a"])).toBe("matched");
    expect(triggerLabelMatch(trigger(["a"], ["C"]), ["a", "c"])).toBe("excluded-label");
    // Upper case on the item's side, as GitHub returns a label created as `Ready-For-Review`.
    expect(triggerLabelMatch(trigger(["ready-for-review"], []), ["Ready-For-Review"])).toBe(
      "matched",
    );
    expect(triggerLabelMatch(trigger(["a"], ["c"]), ["a", "C"])).toBe("excluded-label");
    expect(
      triggerLabelMatch(
        Trigger.make({
          on: StreamName.make("schedule"),
          if: Source.make("true"),
          settings: { cron: "0 9 * * *", tz: "UTC" },
        }),
        [],
      ),
    ).toBe("matched");
  });

  it.effect("round-trips declared label changes and rejects malformed ones", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/implement.md");
      const parse = (field: string) =>
        parser.parseLoopFile(
          file,
          `---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: developer\n${field}---\nDo the task.`,
        );
      expect(Option.isNone((yield* parse("")).labels)).toBe(true);
      const configured = yield* parse(
        [
          "labels:",
          "  on_start:",
          "    remove: [ready-for-agent]",
          "    add: [agent-in-progress]",
          "  on_question:",
          "    add: [ready-for-agent]",
          "",
        ].join("\n"),
      );
      assert(Option.isSome(configured.labels));
      const { onStart, onQuestion, onBlocked } = configured.labels.value;
      expect(onStart).toEqual(
        Option.some(
          LoopLabelChange.make({
            add: [GitHubLabelName.make("agent-in-progress")],
            remove: [GitHubLabelName.make("ready-for-agent")],
          }),
        ),
      );
      expect(onQuestion).toEqual(
        Option.some(LoopLabelChange.make({ add: [GitHubLabelName.make("ready-for-agent")] })),
      );
      expect(Option.isNone(onBlocked)).toBe(true);
      expect(labelChangeAt(configured.labels, "question")).toEqual(onQuestion);
      expect(declaredLabelNames(configured.labels)).toEqual([
        "agent-in-progress",
        "ready-for-agent",
      ]);
      const formatted = formatLoop(configured);
      expect(formatted).toContain("on_start:");
      expect(formatted).not.toContain("on_blocked");
      expect((yield* parser.parseLoopFile(file, formatted)).labels).toEqual(configured.labels);

      for (const [field, message, path] of [
        [
          "labels:\n  on_start:\n    add: [a]\n    remove: [A]\n",
          'not both; "A" is in both',
          ["labels", "on_start", "remove"],
        ],
        [
          "labels:\n  on_blocked:\n    add: [a, A]\n",
          "unique GitHub label names, ignoring case",
          ["labels", "on_blocked", "add"],
        ],
        [
          "labels:\n  on_finish:\n    add: [a]\n",
          "Expected no excess property",
          ["labels", "on_finish"],
        ],
        [
          "labels:\n  onStart:\n    add: [a]\n",
          "Expected no excess property",
          ["labels", "onStart"],
        ],
      ] as const) {
        const failure = yield* parse(field).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
        expect(failure.message).toContain(message);
        expect(failure.details?.map(({ path }) => path)).toContainEqual(path);
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects label changes on a schedule loop in YAML and JSON", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/nightly.md");
      const source = (field: string) =>
        `---\ntrigger:\n  on: schedule\n  cron: "0 3 * * *"\n  if: 'true'\nagent: developer\n${field}---\nCheck the build.`;
      const authored = yield* parser
        .parseLoopFile(file, source("labels:\n  on_start:\n    add: [busy]\n"))
        .pipe(Effect.flip);
      expect(authored.stage).toBe("schema");
      expect(authored.message).toContain("no label changes on a schedule loop");
      expect(authored.details?.map(({ path }) => path)).toContainEqual(["labels"]);

      const valid = yield* parser.parseLoopFile(file, source(""));
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(valid).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        {
          value: {
            ...json,
            labels: { _tag: "Some", value: { onStart: { add: ["busy"], remove: [] } } },
          },
        },
        Option.none(),
      );
      expect(Option.isNone(checked.loop)).toBe(true);
      expect(checked.problems.map(({ message }) => message).join("\n")).toContain(
        "no label changes on a schedule loop",
      );
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect(
    "accepts a check on pull request loops and rejects it on issue and schedule loops",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const check = "check: usine/walkthrough\n";
        const pr = yield* parser.parseLoopFile(
          InstancePath.make("loops/walkthrough.md"),
          `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: developer\npermissions: read\n${check}---\nWrite it.`,
        );
        expect(pr.check).toEqual(Option.some("usine/walkthrough"));
        expect(formatLoop(pr)).toContain(check);
        const invalidRepository = yield* parser
          .parseLoopFile(
            InstancePath.make("loops/walkthrough.md"),
            formatLoop(pr).replace(check, `${check}repository: acme/other\n`),
          )
          .pipe(Effect.flip);
        expect(invalidRepository.message).toContain("must use the trigger repository");
        const reparsed = yield* parser.parseLoopFile(
          InstancePath.make("loops/walkthrough.md"),
          formatLoop(pr),
        );
        expect(reparsed).toEqual(pr);

        const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(pr).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        );
        const { check: _check, ...earlier } = json;
        const stored = yield* parser.checkLoopDraft(
          InstancePath.make("loops/walkthrough.md"),
          { value: earlier },
          Option.none(),
        );
        expect(stored.problems).toEqual([]);
        expect(Option.map(stored.loop, ({ check }) => check)).toEqual(Option.some(Option.none()));

        // A stored loop, from the web UI or the operator API, is checked against the same rule.
        for (const trigger of [
          { on: "github.issue", if: "true" },
          { on: "schedule", cron: "0 3 * * *", if: "true" },
        ]) {
          const refused = yield* parser.checkLoopDraft(
            InstancePath.make("loops/walkthrough.md"),
            { value: { ...json, trigger } },
            Option.none(),
          );
          expect(Option.isNone(refused.loop)).toBe(true);
          expect(refused.problems.map(({ message }) => message).join("\n")).toContain(
            `Expected no check on ${trigger.on === "github.issue" ? "an issue" : "a schedule"} loop`,
          );
        }

        for (const [file, trigger, stream] of [
          ["loops/develop.md", "trigger:\n  on: github.issue\n  if: 'true'\n", "an issue"],
          [
            "loops/nightly.md",
            "trigger:\n  on: schedule\n  cron: \"0 3 * * *\"\n  if: 'true'\n",
            "a schedule",
          ],
        ] as const) {
          const failure = yield* parser
            .parseLoopFile(
              InstancePath.make(file),
              `---\n${trigger}agent: developer\n${check}---\nRun.`,
            )
            .pipe(Effect.flip);
          expect(failure.stage).toBe("schema");
          expect(failure.message).toContain(`Expected no check on ${stream} loop`);
          expect(failure.details?.map(({ path }) => path)).toContainEqual(["check"]);
        }

        const blank = yield* parser
          .parseLoopFile(
            InstancePath.make("loops/walkthrough.md"),
            `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: developer\ncheck: " usine"\n---\nWrite it.`,
          )
          .pipe(Effect.flip);
        expect(blank.message).toContain("without leading or trailing spaces");
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("accepts integer priorities and checks CEL priorities against the trigger stream", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const source = (field: string) =>
        `---\ntrigger:\n  on: github.pr\n  if: 'true'\nagent: reviewer\n${field}---\nReview the Item.`;
      const parse = (field: string) =>
        parser.parseLoopFile(InstancePath.make("loops/review.md"), source(field));

      expect(Option.isNone((yield* parse("")).priority)).toBe(true);

      expect((yield* parse("priority: 2\n")).priority).toStrictEqual(Option.some(2));
      for (const value of [0, -1])
        expect((yield* parse(`priority: ${value}\n`)).priority).toStrictEqual(Option.some(value));

      expect((yield* parse("priority: 1.5\n").pipe(Effect.flip)).stage).toBe("schema");
      const expression = 'item.labels.nodes.exists(l, l.name == "low-priority") ? -1 : 0';

      expect((yield* parse(`priority: '${expression}'\n`)).priority).toStrictEqual(
        Option.some(expression),
      );

      expect((yield* parse("priority: item.additions\n")).priority).toStrictEqual(
        Option.some("item.additions"),
      );
      const wrongStream = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/review.md"),
          source("priority: item.additions\n").replace("on: github.pr", "on: github.issue"),
        )
        .pipe(Effect.flip);
      expect(wrongStream.stage).toBe("expression");
      const scheduled = yield* parser.parseLoopFile(
        InstancePath.make("loops/daily.md"),
        `---\ntrigger: { on: schedule, cron: "0 9 * * *", tz: UTC, if: 'true' }\nagent: reviewer\npriority: 'item.tick.tz == "UTC" ? -1 : 0'\n---\nReview.`,
      );
      expect(Option.isSome(scheduled.priority)).toBe(true);
      for (const invalid of ["high", "item.missing", "true", "1.5", "1u", "[]"])
        expect((yield* parse(`priority: '${invalid}'\n`).pipe(Effect.flip)).stage).toBe(
          "expression",
        );
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("round-trips labels.on_green and lets a loop with a CI policy declare outcomes", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const loop = (stream: "github.issue" | "github.pr", fields: string) =>
        `---\ntrigger: { on: ${stream}, if: 'true' }\nagent: developer\nci:\n  fix_loop: fix\n  timeout_seconds: 60\n${fields}---\nDevelop.`;
      const file = InstancePath.make("loops/develop.md");
      const develop = yield* parser.parseLoopFile(
        file,
        loop(
          "github.issue",
          "labels:\n  on_green:\n    remove: [agent-in-progress]\n    pull_request:\n      add: [ready-for-review]\n",
        ),
      );
      const green = Option.flatMap(develop.labels, ({ onGreen }) => onGreen);
      expect(green).toStrictEqual(
        Option.some(
          LoopGreenLabels.make({
            remove: [GitHubLabelName.make("agent-in-progress")],
            pullRequest: Option.some(
              LoopLabelChange.make({ add: [GitHubLabelName.make("ready-for-review")] }),
            ),
          }),
        ),
      );
      expect(declaredLabelNames(develop.labels)).toEqual(["agent-in-progress", "ready-for-review"]);
      const formatted = formatLoop(develop);
      expect(formatted).toContain("pull_request:");
      expect((yield* parser.parseLoopFile(file, formatted)).labels).toStrictEqual(develop.labels);

      const quiet = yield* parser.parseLoopFile(
        file,
        loop("github.issue", "labels:\n  on_green: {}\n"),
      );
      expect(Option.flatMap(quiet.labels, ({ onGreen }) => onGreen)).toStrictEqual(
        Option.some(LoopGreenLabels.make({})),
      );

      const fix = yield* parser.parseLoopFile(
        InstancePath.make("loops/fix.md"),
        loop(
          "github.pr",
          "labels:\n  on_green:\n    add: [ready-for-review]\n  outcomes:\n    nothing-to-fix:\n      when: CI has nothing to fix.\n      add: [ready-for-review]\n",
        ),
      );
      expect(
        Option.flatMap(fix.labels, ({ outcomes }) => outcomes).pipe(Option.map(Object.keys)),
      ).toStrictEqual(Option.some(["nothing-to-fix"]));

      // Without a CI policy, an issue loop's report picks the outcome, so it can declare them.
      const triage = yield* parser.parseLoopFile(
        InstancePath.make("loops/triage.md"),
        `---
trigger: { on: github.issue, if: 'true' }
agent: developer
labels:
  outcomes:
    accepted:
      when: The issue is ready for an agent.
      add: [ready-for-agent]
---
Triage.`,
      );
      expect(Option.isNone(triage.ci)).toBe(true);
      expect(
        Option.flatMap(triage.labels, ({ outcomes }) => outcomes).pipe(Option.map(Object.keys)),
      ).toStrictEqual(Option.some(["accepted"]));

      const scheduled = yield* parser.parseLoopFile(
        InstancePath.make("loops/nightly.md"),
        `---\ntrigger: { on: schedule, cron: "0 9 * * *", tz: UTC, if: 'true' }\nagent: developer\nci:\n  fix_loop: fix\n  timeout_seconds: 60\n---\nDevelop.`,
      );
      expect(Option.isSome(scheduled.ci)).toBe(true);
      expect(scheduled.labels).toStrictEqual(Option.none());
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("requires a work repository on streams without repository scope", () =>
    Effect.gen(function* () {
      const [issue] = testStreams;
      assert(issue !== undefined);
      const catalog = yield* makeStreamCatalog([
        { ...issue, name: StreamName.make("test.ticket"), repository: "none" },
      ]);
      const parser = makeConfigParser(makeExpressionEngine(), catalog);
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/develop.md"),
          "---\ntrigger: { on: test.ticket, if: 'true' }\nagent: developer\n---\nDevelop.",
        )
        .pipe(Effect.flip);
      expect(failure.message).toContain("A loop on test.ticket must set repository");
      expect(failure.details?.map(({ path }) => path)).toEqual([["repository"]]);
    }),
  );

  it.effect("rejects a CI policy on a stream that doesn't list ci", () =>
    Effect.gen(function* () {
      const [issue] = testStreams;
      assert(issue !== undefined);
      const catalog = yield* makeStreamCatalog([
        ...testStreams,
        { ...issue, name: StreamName.make("test.ticket"), label: "ticket", loopKeys: [] },
      ]);
      const parser = makeConfigParser(makeExpressionEngine(), catalog);
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/develop.md"),
          "---\ntrigger: { on: test.ticket, if: 'true' }\nagent: developer\nci:\n  fix_loop: fix\n  timeout_seconds: 60\n---\nDevelop.",
        )
        .pipe(Effect.flip);
      expect(failure.stage).toBe("schema");
      expect(failure.message).toContain(
        "Expected no CI policy on a ticket loop, whose runs push nothing that CI checks",
      );
      expect(failure.details?.map(({ path }) => path)).toEqual([["ci"]]);
    }),
  );

  it.effect("rejects a CI policy without labels.on_green and on_green without one", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/develop.md");
      const ci = "ci:\n  fix_loop: fix\n  timeout_seconds: 60\n";
      const source = (stream: "github.issue" | "github.pr", fields: string) =>
        `---\ntrigger: { on: ${stream}, if: 'true' }\nagent: developer\n${fields}---\nDevelop.`;
      for (const [stream, fields, message, path] of [
        [
          "github.issue",
          ci,
          "Expected on_green on a loop with a CI policy",
          ["labels", "on_green"],
        ],
        [
          "github.issue",
          `${ci}labels:\n  on_start:\n    add: [agent-in-progress]\n`,
          "Expected on_green on a loop with a CI policy",
          ["labels", "on_green"],
        ],
        [
          "github.issue",
          "labels:\n  on_green: {}\n",
          "Expected no on_green on a loop without a CI policy",
          ["labels", "on_green"],
        ],
        [
          "github.pr",
          `${ci}labels:\n  on_green:\n    pull_request:\n      add: [ready-for-review]\n`,
          "Expected no pull_request change on a pull request loop",
          ["labels", "on_green", "pull_request"],
        ],
        [
          "github.issue",
          `${ci}labels:\n  on_green:\n    pull_request:\n      add: [done]\n      remove: [Done]\n`,
          'not both; "Done" is in both',
          ["labels", "on_green", "pull_request", "remove"],
        ],
        [
          "github.issue",
          `${ci}labels:\n  on_green:\n    add: [done]\n    remove: [done]\n`,
          'not both; "done" is in both',
          ["labels", "on_green", "remove"],
        ],
        [
          "github.issue",
          `${ci}labels:\n  on_green: {}\n  outcomes:\n    nothing-to-fix:\n      when: CI has nothing to fix.\n`,
          "Expected no outcomes on an issue loop with a CI policy",
          ["labels", "outcomes"],
        ],
      ] as const) {
        const failure = yield* parser.parseLoopFile(file, source(stream, fields)).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
        expect(failure.message).toContain(message);
        expect(failure.details?.map(({ path }) => path)).toContainEqual(path);
      }
      const scheduled = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/nightly.md"),
          `---\ntrigger: { on: schedule, cron: "0 9 * * *", tz: UTC, if: 'true' }\nagent: developer\n${ci}labels:\n  on_green: {}\n---\nDevelop.`,
        )
        .pipe(Effect.flip);
      expect(scheduled.message).toContain("Expected no label changes on a schedule loop");
      expect(scheduled.details?.map(({ path }) => path)).toContainEqual(["labels"]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects ci.on_green in YAML and JSON with a message that names labels.on_green", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/develop.md");
      const source = `---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\nci:\n  fix_loop: fix\n  timeout_seconds: 60\n  on_green:\n    - { item: pullRequest.number, add: [ready-for-review] }\nlabels:\n  on_green: {}\n---\nDevelop.`;
      const authored = yield* parser.parseLoopFile(file, source).pipe(Effect.flip);
      expect(authored.message).toBe(RETIRED_CI_ON_GREEN_MESSAGE);
      expect(authored.message).toContain("labels.on_green");
      expect(authored.details?.map(({ path }) => path)).toEqual([["ci", "on_green"]]);
      const draft = yield* parser.checkLoopDraft(file, { text: source }, Option.none());
      expect(draft.problems.map(({ message }) => message)).toEqual([RETIRED_CI_ON_GREEN_MESSAGE]);

      const valid = yield* parser.parseLoopFile(
        file,
        source.replace(
          "  on_green:\n    - { item: pullRequest.number, add: [ready-for-review] }\n",
          "",
        ),
      );
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(valid).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        {
          value: {
            ...json,
            ci: { _tag: "Some", value: { fixLoop: "fix", timeoutSeconds: 60, onGreen: [] } },
          },
        },
        Option.none(),
      );
      expect(checked.problems.map(({ message }) => message)).toEqual([RETIRED_CI_ON_GREEN_MESSAGE]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("reads an unquoted boolean if: as the CEL literal and explains other values", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (trigger: string) =>
        parser.parseLoopFile(
          InstancePath.make("loops/always.md"),
          `---\ntrigger:\n${trigger}agent: developer\n---\nDo the work.`,
        );

      expect((yield* parse("  on: github.issue\n  if: true\n")).trigger.if).toBe("true");

      expect((yield* parse("  on: github.pr\n  if: false\n")).trigger.if).toBe("false");
      const schedule = yield* parse("  on: schedule\n  if: true\n  cron: '0 9 * * 1'\n");
      expect(schedule.trigger.if).toBe("true");
      assert(schedule.trigger.on === "schedule");
      expect(schedule.trigger.settings).toEqual({ cron: "0 9 * * 1", tz: "UTC" });
      for (const value of ["3", "[ready]", "", "{ state: OPEN }"]) {
        const failure = yield* parse(`  on: github.issue\n  if: ${value}\n`).pipe(Effect.flip);
        expect(failure.stage).toBe("schema");
        expect(failure.message).toContain(
          "Expected a CEL expression. Quote the value so that YAML reads it as a string.",
        );
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("fails a loop whose prompt leaves an interpolation unclosed", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/broken-prompt.md"),
          [
            "---",
            "trigger:",
            "  on: github.issue",
            "  if: 'true'",
            "agent: developer",
            "---",
            "Implement {{ item.title",
          ].join("\n"),
        )
        .pipe(Effect.flip);

      expect(failure.stage).toBe("expression");
      expect(failure.message).toContain("The prompt has an unclosed {{ at character");
    }).pipe(Effect.provide(testParserLayer)),
  );
});

describe("Streams", () => {
  const parse = (trigger: string, fields = "") =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      return yield* parser.parseLoopFile(
        InstancePath.make("loops/develop.md"),
        `---\ntrigger:\n${trigger}agent: developer\n${fields}---\nDevelop.`,
      );
    });
  const paths = (failure: ConfigFileError) => failure.details?.map(({ path }) => path);
  const encodedTrigger = (loop: LoopFile) =>
    Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ trigger: Schema.Json }))),
      Effect.map(({ trigger }) => trigger),
    );

  it.effect("reads the old stream names of loop files and writes only the new ones", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const fs = yield* FileSystem.FileSystem;
      for (const [fixture, old, stream] of [
        ["start-dev", "on: issue\n", "github.issue"],
        ["act-on-findings", "on: pr\n", "github.pr"],
      ] as const) {
        const file = InstancePath.make(`loops/${fixture}.md`);
        const text = yield* fs.readFileString(`${acceptanceRoot}/${file}`);
        expect(text).toContain(old);
        const loop = yield* parser.parseLoopFile(file, text);
        expect(loop.trigger.on).toBe(stream);
        const renamed = yield* parser.parseLoopFile(file, text.replace(old, `on: ${stream}\n`));
        expect(renamed).toEqual(loop);
        const formatted = formatLoop(loop);
        expect(formatted).toContain(`  on: ${stream}\n`);
        expect(formatted).not.toContain(`  ${old}`);
        const reparsed = yield* parser.parseLoopFile(file, formatted);
        expect(reparsed).toEqual(loop);
        const encoded = yield* encodedTrigger(loop);
        expect(encoded).toMatchObject({ on: stream });
      }
    }).pipe(Effect.provide(Layer.merge(testParserLayer, NodeFileSystem.layer))),
  );

  it.effect("reads the old stream name of a stored loop and writes the new one", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/develop.md");
      const loop = yield* parse("  on: github.issue\n  label: ready\n");
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      expect(json.trigger).toEqual({ on: "github.issue", label: ["ready"] });
      const stored = { ...json, trigger: { on: "issue", label: ["ready"] } };
      const checked = yield* parser.checkLoopDraft(file, { value: stored }, Option.none());
      expect(checked.problems).toEqual([]);
      assert(Option.isSome(checked.loop));
      expect(checked.loop.value).toEqual(loop);
      const encoded = yield* encodedTrigger(checked.loop.value);
      expect(encoded).toEqual({
        on: "github.issue",
        label: ["ready"],
      });
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("fails a loop on a stream that isn't registered at trigger.on", () =>
    Effect.gen(function* () {
      const file = InstancePath.make("loops/triage.md");
      const source =
        "---\ntrigger:\n  on: sentry.issue\n  if: 'true'\nagent: developer\n---\nTriage.";
      const catalog = yield* makeStreamCatalog([]);
      const empty = makeConfigParser(makeExpressionEngine(), catalog);
      const unregistered = yield* empty.parseLoopFile(file, source).pipe(Effect.flip);
      expect(unregistered.stage).toBe("schema");
      expect(paths(unregistered)).toEqual([["trigger", "on"]]);
      expect(unregistered.message).toContain("sentry.issue isn't one, and no stream is registered");

      const parser = yield* ConfigParser;
      const listed = yield* parser.parseLoopFile(file, source).pipe(Effect.flip);
      expect(paths(listed)).toEqual([["trigger", "on"]]);
      expect(listed.message).toContain(
        "Expected a registered stream: github.issue, github.pr, schedule; sentry.issue isn't one",
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        { value: { name: "triage", trigger: { on: "sentry.issue", if: "true" } } },
        Option.none(),
      );
      expect(Option.isNone(checked.loop)).toBe(true);
      expect(checked.problems.flatMap((problem) => paths(problem) ?? [])).toContainEqual([
        "trigger",
        "on",
      ]);
      expect(
        parser.unknownStream(file, { trigger: { on: "sentry.issue" } }).pipe(Option.isSome),
      ).toBe(true);
      expect(parser.unknownStream(file, { trigger: { on: "issue" } })).toEqual(Option.none());
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("decodes a trigger's settings with its stream's schema", () =>
    Effect.gen(function* () {
      const cron = yield* parse("  on: github.issue\n  if: 'true'\n  cron: '0 9 * * *'\n").pipe(
        Effect.flip,
      );
      expect(cron.stage).toBe("schema");
      expect(paths(cron)).toEqual([["trigger", "cron"]]);

      const schedule = yield* parse("  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n");
      expect(schedule.trigger.settings).toEqual({ cron: "0 9 * * *", tz: "UTC" });
      expect(formatLoop(schedule)).toContain(
        'trigger:\n  on: schedule\n  if: "true"\n  cron: 0 9 * * *\n  tz: UTC\n',
      );
      const missing = yield* parse("  on: schedule\n  if: 'true'\n").pipe(Effect.flip);
      expect(paths(missing)).toEqual([["trigger", "cron"]]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("defaults item access to exclusive and accepts shared only on item streams", () =>
    Effect.gen(function* () {
      const trigger = "  on: github.issue\n  label: ready\n";
      expect((yield* parse(trigger)).item).toBe("exclusive");
      expect((yield* parse(trigger, "item: shared\n")).item).toBe("shared");
      const invalid = yield* parse(trigger, "item: other\n").pipe(Effect.flip);
      expect(paths(invalid)).toEqual([["item"]]);
      const tick = "  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n";
      expect((yield* parse(tick)).item).toBeUndefined();
      for (const mode of ["shared", "exclusive"]) {
        const error = yield* parse(tick, `item: ${mode}\n`).pipe(Effect.flip);
        expect(paths(error)).toEqual([["item"]]);
        expect(error.message).toContain("Expected no `item` on a schedule loop");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("reads backfill on an item stream and refuses it on a schedule", () =>
    Effect.gen(function* () {
      const issue = yield* parse("  on: github.issue\n  label: ready\n  backfill: false\n");
      expect(issue.trigger.backfill).toBe(false);
      const encoded = yield* encodedTrigger(issue);
      expect(encoded).toEqual({
        on: "github.issue",
        label: ["ready"],
        backfill: false,
      });
      const unset = yield* parse("  on: github.issue\n  label: ready\n");
      expect(unset.trigger.backfill).toBe(undefined);
      const schedule = yield* parse(
        "  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n  backfill: true\n",
      ).pipe(Effect.flip);
      expect(paths(schedule)).toEqual([["trigger", "backfill"]]);
      expect(schedule.message).toContain("Expected no `backfill` on a schedule loop");
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("requires an if condition on a stream whose condition is required", () =>
    Effect.gen(function* () {
      const failure = yield* parse("  on: schedule\n  cron: '0 9 * * *'\n").pipe(Effect.flip);
      expect(paths(failure)).toEqual([["trigger", "if"]]);
      expect(failure.message).toContain(
        "Expected an `if` condition, which a schedule loop requires",
      );
    }).pipe(Effect.provide(testParserLayer)),
  );
});

describe("InstanceFolder", () => {
  it.effect("loads the three acceptance loops and quarantines broken siblings", () =>
    Effect.gen(function* () {
      const folder = yield* InstanceFolder;
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const loaded = yield* folder.load(acceptanceRoot).pipe(Effect.withLogger(logger));

      expect(warnings).toContainEqual([
        "Agent file left out of the roster; Loops that use it are quarantined",
        {
          file: "agents/intern.md",
          stage: "schema",
          message: loaded.invalidAgents[0]?.error.message,
        },
      ]);
      expect(warnings).toContainEqual([
        "Loop quarantined; it opens no Runs until its file is fixed",
        {
          file: "loops/unknown-agent.md",
          stage: "reference",
          message:
            'Unknown agent "ghost": agents/ghost.md is missing or invalid. Fix the agent file, or set agent to an existing agent.',
          expression: undefined,
        },
      ]);
      expect(warnings).toContainEqual([
        "Loop quarantined; it opens no Runs until its file is fixed",
        expect.objectContaining({
          file: "loops/broken-loop.md",
          stage: "expression",
          expression: 'item.labels.nodes.exists(label, label.nmae == "ready")',
        }),
      ]);

      expect(loaded.loops.map(({ name }) => name)).toEqual([
        "act-on-findings",
        "review-pr",
        "start-dev",
      ]);
      expect(loaded.quarantinedLoops.map(({ file }) => file)).toEqual([
        "loops/broken-loop.md",
        "loops/unknown-agent.md",
      ]);
      expect(loaded.quarantinedLoops[0]?.error.message).toContain("No such key: nmae");
      expect(Option.getOrNull(loaded.quarantinedLoops[0]?.error.expression ?? Option.none())).toBe(
        'item.labels.nodes.exists(label, label.nmae == "ready")',
      );
      expect(loaded.quarantinedLoops[1]?.error.message).toBe(
        'Unknown agent "ghost": agents/ghost.md is missing or invalid. Fix the agent file, or set agent to an existing agent.',
      );
      expect(loaded.agents.map(({ name }) => name)).toEqual(["developer", "reviewer"]);
      expect(loaded.invalidAgents.map(({ file }) => file)).toEqual(["agents/intern.md"]);
      expect(loaded.invalidAgents[0]?.error.stage).toBe("schema");
    }).pipe(Effect.provide(instanceFolderLayer)),
  );

  it.effect("requires the repo and tag selector axes to match together", () =>
    Effect.gen(function* () {
      const folder = yield* InstanceFolder;
      const loaded = yield* folder.load(acceptanceRoot);
      const loop = loaded.loops.find(({ name }) => name === "start-dev");
      expect(loop).toBeDefined();
      if (loop === undefined) return;

      const repo = Schema.decodeUnknownEffect(ManagedRepo);
      const decodedValue6 = yield* repo({ name: "basaltbytes/usine", tags: ["active"] });
      expect(matchesSelector(loop.selector, decodedValue6)).toBe(true);
      const decodedValue5 = yield* repo({ name: "basaltbytes/usine", tags: ["dormant"] });
      expect(matchesSelector(loop.selector, decodedValue5)).toBe(false);
      const decodedValue4 = yield* repo({ name: "basaltbytes/other", tags: ["active"] });
      expect(matchesSelector(loop.selector, decodedValue4)).toBe(false);
      const decodedValue3 = yield* repo({ name: "basaltbytes/other", tags: [] });
      expect(matchesSelector(Option.none(), decodedValue3)).toBe(true);
    }).pipe(Effect.provide(instanceFolderLayer)),
  );

  it.effect("resolves and matches selector repositories ignoring case", () =>
    Effect.gen(function* () {
      const folder = yield* InstanceFolder;
      const parser = yield* ConfigParser;
      const loaded = yield* folder.load(acceptanceRoot);
      const file = InstancePath.make("loops/mixed-case.md");
      const loop = yield* parser.parseLoopFile(
        file,
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nselector:\n  repos: [BasaltBytes/Usine]\nstep: implement\nagent: developer\n---\nWork on the Item.",
      );

      const references = referenceIndex(loaded.config, loaded.agents);
      expect(Option.isNone(loopReferenceFailure(file, loop, references))).toBe(true);
      expect(() =>
        LoadedInstance.make({
          config: loaded.config,
          agents: loaded.agents,
          invalidAgents: loaded.invalidAgents,
          loops: [...loaded.loops, loop],
          quarantinedLoops: loaded.quarantinedLoops,
          warnings: loaded.warnings,
        }),
      ).not.toThrow();
      expect(() => LoadedInstance.make({ ...loaded, agents: [] })).toThrow();
      const repo = Schema.decodeUnknownEffect(ManagedRepo);
      const decodedValue2 = yield* repo({ name: "basaltbytes/usine" });
      expect(matchesSelector(loop.selector, decodedValue2)).toBe(true);
      const decodedValue1 = yield* repo({ name: "basaltbytes/other" });
      expect(matchesSelector(loop.selector, decodedValue1)).toBe(false);
    }).pipe(Effect.provide(Layer.merge(instanceFolderLayer, testParserLayer))),
  );
});

describe("YamlWriter", () => {
  it.effect("retains CRLF newline style in standalone and frontmatter edits", () =>
    Effect.gen(function* () {
      const updatedYaml = yield* updateYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\r\nrepos: []\r\n",
        YamlEdit.make({ path: ["version"], value: 1 }),
      );
      expect(updatedYaml).toBe("version: 1\r\nrepos: []\r\n");

      const updatedMarkdown = yield* updateFrontmatter(
        InstancePath.make("agents/developer.md"),
        "---\r\nharness: codex\r\nmodel: gpt-5\r\neffort: medium\r\n---\r\nPersona body.",
        YamlEdit.make({ path: ["effort"], value: "high" }),
      );
      expect(updatedMarkdown).toBe(
        "---\r\nharness: codex\r\nmodel: gpt-5\r\neffort: high\r\n---\r\nPersona body.",
      );
    }),
  );

  it.effect("does not treat a frontmatter-prefix line as the closing delimiter", () =>
    Effect.gen(function* () {
      const source = [
        "---",
        "harness: codex",
        "---not-a-delimiter: true",
        "effort: medium",
        "---",
        "Persona body.",
      ].join("\n");
      const updated = yield* updateFrontmatter(
        InstancePath.make("agents/developer.md"),
        source,
        YamlEdit.make({ path: ["effort"], value: "high" }),
      );

      expect(updated).toContain('"---not-a-delimiter": true');
      expect(updated).toContain("effort: high");
      expect(updated.endsWith("Persona body.")).toBe(true);
    }),
  );
});

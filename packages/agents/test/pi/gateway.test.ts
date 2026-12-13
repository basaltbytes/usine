import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { NodeFileSystem } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Option } from "effect";
import { pi } from "../../src/harness/pi/descriptor.ts";

it.live("Pi sends the caller token separately from its ChatGPT placeholder over SSE", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    assert(Option.isSome(pi.worker.credential));
    const credential = pi.worker.credential.value;
    const wiring = credential
      .gatewayWiring(Option.some("subscription"))
      .render(`http://llm.gw.test/openai-responses${credential.slotPath}`, home);
    for (const [path, contents] of wiring.files) yield* fs.writeFileString(path, contents);
    const agentDir = wiring.environment.PI_CODING_AGENT_DIR;
    assert.strictEqual(agentDir, home);
    const settings = SettingsManager.create(home, agentDir, { projectTrusted: false });
    const transport = settings.getTransport();
    assert.strictEqual(transport, "sse");
    const runtime = yield* Effect.promise(() =>
      ModelRuntime.create({
        authPath: `${agentDir}/auth.json`,
        modelsPath: `${agentDir}/models.json`,
        refreshOnCreate: false,
      }),
    );
    const model = runtime.getModel("openai-codex", "gpt-6-luna");
    assert(model !== undefined);
    const requests: Array<Request> = [];
    yield* Effect.promise(() =>
      runtime
        .streamSimple(
          model,
          {
            messages: [{ role: "user", content: "Hello", timestamp: 0 }],
          },
          {
            transport,
            env: { [wiring.tokenVariable]: "test-caller" },
            fetch: (url, init) => {
              requests.push(new Request(url, init));
              return Promise.resolve(
                new Response(
                  'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
                  { headers: { "content-type": "text/event-stream" } },
                ),
              );
            },
          },
        )
        .result(),
    );
    const [request] = requests;
    assert(request !== undefined);
    assert.strictEqual(request.url, "http://llm.gw.test/openai-responses/v1/codex/responses");
    assert.strictEqual(request.method, "POST");
    assert.strictEqual(request.headers.get("x-usine-gateway-token"), "test-caller");
    assert.strictEqual(request.headers.get("chatgpt-account-id"), "usine");
    assert.notInclude(request.headers.get("authorization") ?? "", "test-caller");
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

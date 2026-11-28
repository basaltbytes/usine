import { jsonKey } from "@usine/core/json-key";
// SDK hooks, transactions, and async iterators require Promise callbacks.
// @effect-diagnostics asyncFunction:off
import { strict as assert } from "node:assert";
import { once } from "node:events";
// The standalone fixture writes Pi's settings synchronously before installing the dispatcher.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, writeFileSync } from "node:fs";
// The Node server adapter requires native HTTP server and connection types.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { connect } from "node:net";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, Schema } from "effect";
import { EnvHttpProxyAgent, fetch as undiciFetch, getGlobalDispatcher } from "undici";
import { installHttpDispatcher } from "../../src/http-dispatcher.ts";
import { collectLogs } from "../logs.ts";

assert(process.argv[2]);
const directory = InstanceDirectory.make(process.argv[2]);
const scenario = process.argv[3];
const initialDispatcher = getGlobalDispatcher();
const initialFetch = globalThis.fetch;

const origin = createServer((request, response) => {
  if (request.url === "/broken") {
    response.writeHead(200, { "content-length": "1000" });
    response.write("partial");
    // The native fault-injection callback destroys a partially written response after one tick.
    // @effect-diagnostics-next-line globalTimers:off
    setTimeout(() => response.destroy(), 20);
    return;
  }
  response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
  response.end(gzipSync(jsonKey({ ok: true })));
});
origin.listen(0, "127.0.0.1");
await once(origin, "listening");
// The proxy callback reads the listening port synchronously.
// @effect-diagnostics-next-line schemaSync:off
const originAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(
  origin.address(),
);

const tunnels: Array<string | undefined> = [];
const proxy = createServer();
proxy.on("connect", (request, socket, head) => {
  tunnels.push(request.url);
  const upstream = connect(originAddress.port, "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
// The standalone fixture configures the proxy before installing the dispatcher.
// @effect-diagnostics-next-line schemaSync:off
const proxyAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(
  proxy.address(),
);
const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
if (scenario === "environment") {
  // This fixture verifies the dispatcher's process-wide environment mutation.
  // @effect-diagnostics-next-line processEnv:off
  process.env.HTTP_PROXY = proxyUrl;
  // This fixture verifies the dispatcher's process-wide environment mutation.
  // @effect-diagnostics-next-line processEnv:off
  process.env.HTTPS_PROXY = proxyUrl;
}
// undici reads a lowercase variable first, even an empty one, and HTTPS falls back to HTTP's proxy.
const lowercase = { "lowercase-https": ["", proxyUrl], "lowercase-http": [proxyUrl, ""] }[
  scenario ?? ""
];
if (lowercase !== undefined) {
  // This fixture verifies the proxy sources under undici's lowercase precedence.
  // @effect-diagnostics-next-line processEnv:off
  process.env.http_proxy = lowercase[0];
  // This fixture verifies the proxy sources under undici's lowercase precedence.
  // @effect-diagnostics-next-line processEnv:off
  process.env.https_proxy = lowercase[1];
}
mkdirSync(join(directory, "pi"));
writeFileSync(
  join(directory, "pi/settings.json"),
  scenario === "malformed"
    ? `{ "httpProxy": "${proxyUrl}", }`
    : jsonKey({
        httpProxy: scenario === "environment" ? "invalid-proxy" : `  ${proxyUrl}  `,
      }),
);
// Project settings must not control the orchestrator's process-wide proxy.
mkdirSync(join(directory, ".pi"));
writeFileSync(
  join(directory, ".pi/settings.json"),
  jsonKey({ httpProxy: "invalid-project-proxy" }),
);

const logs = collectLogs(["Info", "Warn"]);
const install = () =>
  Effect.runPromise(installHttpDispatcher(directory).pipe(Effect.provide(logs.layer)));
const messages = () => logs.records.map(({ level, message }) => [level, message]);

try {
  assert.strictEqual(getGlobalDispatcher(), initialDispatcher);
  await install();
  const dispatcher = getGlobalDispatcher();
  assert(dispatcher instanceof EnvHttpProxyAgent);
  assert.notStrictEqual(dispatcher, initialDispatcher);
  const installed = {
    bodyTimeoutMs: 300_000,
    headersTimeoutMs: 300_000,
    replacedFetch: true,
  };
  if (scenario === "malformed") {
    // A malformed Pi settings file is reported and gives no proxy default.
    const [warning, ...rest] = messages();
    assert.deepStrictEqual(rest, [
      [
        "Info",
        [
          "HTTP dispatcher installed",
          { ...installed, httpProxySource: "none", httpsProxySource: "none" },
        ],
      ],
    ]);
    // The warning's error text is Node's JSON parser message.
    // @effect-diagnostics-next-line schemaSync:off
    const [level, [text, fields]] = Schema.decodeUnknownSync(
      Schema.Tuple([
        Schema.Literal("Warn"),
        Schema.Tuple([Schema.String, Schema.Struct({ path: Schema.String, error: Schema.String })]),
      ]),
    )(warning);
    assert.strictEqual(level, "Warn");
    assert.strictEqual(text, "Pi's global settings unreadable; no proxy default from Pi");
    assert.strictEqual(fields.path, join(directory, "pi/settings.json"));
    assert.match(fields.error, /JSON/);
    // This fixture verifies that no proxy variable was filled.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTP_PROXY, undefined);
    // This fixture verifies that no proxy variable was filled.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTPS_PROXY, undefined);
    // This fixture exercises the installed global fetch override directly.
    // @effect-diagnostics-next-line globalFetch:off
    const direct = await fetch(`http://127.0.0.1:${originAddress.port}/json`);
    assert.deepStrictEqual(await direct.json(), { ok: true });
  } else if (lowercase !== undefined) {
    // Pi's proxy fills the unset uppercase variables, but the lowercase ones decide each scheme.
    assert.deepStrictEqual(messages(), [
      [
        "Info",
        [
          "HTTP dispatcher installed",
          scenario === "lowercase-https"
            ? { ...installed, httpProxySource: "none", httpsProxySource: "environment" }
            : { ...installed, httpProxySource: "environment", httpsProxySource: "environment" },
        ],
      ],
    ]);
    // This fixture verifies the dispatcher's process-wide environment mutation.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTP_PROXY, proxyUrl);
    // This fixture verifies the dispatcher's process-wide environment mutation.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTPS_PROXY, proxyUrl);
  } else {
    const source = scenario === "environment" ? "environment" : "pi-settings";
    assert.deepStrictEqual(messages(), [
      [
        "Info",
        [
          "HTTP dispatcher installed",
          { ...installed, httpProxySource: source, httpsProxySource: source },
        ],
      ],
    ]);
    // This fixture verifies the dispatcher's process-wide environment mutation.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTP_PROXY, proxyUrl);
    // This fixture verifies the dispatcher's process-wide environment mutation.
    // @effect-diagnostics-next-line processEnv:off
    assert.strictEqual(process.env.HTTPS_PROXY, proxyUrl);
    assert.notStrictEqual(globalThis.fetch, initialFetch);
    assert.strictEqual(globalThis.fetch, undiciFetch);
    await install();
    assert.strictEqual(getGlobalDispatcher(), dispatcher);
    assert.deepStrictEqual(messages().at(-1), [
      "Info",
      ["HTTP dispatcher already installed; restart the server to change it"],
    ]);

    // This fixture exercises the installed global fetch override directly.
    // @effect-diagnostics-next-line globalFetch:off
    const direct = await fetch(`http://127.0.0.1:${originAddress.port}/json`);
    assert.deepStrictEqual(await direct.json(), { ok: true });
    assert.strictEqual(tunnels.length, 0);
    // This fixture exercises the installed global fetch override directly.
    // @effect-diagnostics-next-line globalFetch:off
    const proxied = await fetch(`http://pi.invalid:${originAddress.port}/json`);
    assert.deepStrictEqual(await proxied.json(), { ok: true });
    assert.deepStrictEqual(tunnels, [`pi.invalid:${originAddress.port}`]);
    await assert.rejects(
      // This fixture exercises the installed global fetch override directly.
      // @effect-diagnostics-next-line globalFetch:off
      fetch(`http://127.0.0.1:${originAddress.port}/broken`).then((response) => response.text()),
    );
    // This fixture exercises the installed global fetch override directly.
    // @effect-diagnostics-next-line globalFetch:off
    const recovered = await fetch(`http://127.0.0.1:${originAddress.port}/json`);
    assert.deepStrictEqual(await recovered.json(), { ok: true });
  }
} finally {
  await getGlobalDispatcher().destroy();
  await Effect.runPromise(
    Effect.all(
      [
        Effect.callback<void>((resume) => {
          origin.close(() => resume(Effect.void));
        }),
        Effect.callback<void>((resume) => {
          proxy.close(() => resume(Effect.void));
        }),
      ],
      { concurrency: "unbounded" },
    ),
  );
}

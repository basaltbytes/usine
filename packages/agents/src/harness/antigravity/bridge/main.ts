// Standalone Node.js bridge bundled by esbuild and run on the worker host when an Antigravity ACP
// session serves usine host tools. Starts a loopback HTTP MCP server (127.0.0.1:0) authenticated
// with a per-session bearer token, spawns `agy acp --stdio`, envelopes all child stdout lines so
// child output can never forge bridge control messages, and relays MCP JSON-RPC calls over stdio.
// @effect-diagnostics nodeBuiltinImport:off -- Standalone Node bridge runs on worker hosts without Effect.
// @effect-diagnostics globalJson:off -- Standalone Node bridge parses JSON lines without Schema.
// @effect-diagnostics processEnv:off -- Standalone Node bridge reads its launch configuration from process.env.
/* oxlint-disable usine/no-runtime-typeof, usine/no-unknown-parameters, usine/no-unknown-returns, usine/require-safety-comment-for-type-assertion -- This standalone program parses its JSON lines without Schema. */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { constants } from "node:os";
import { createInterface } from "node:readline";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

interface BridgeConfig {
  readonly args: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<string>;
}

const rawConfig = process.env.USINE_ANTIGRAVITY_BRIDGE_CONFIG;
if (rawConfig === undefined) {
  process.stderr.write("Missing USINE_ANTIGRAVITY_BRIDGE_CONFIG\n");
  process.exit(1);
}
const config = JSON.parse(rawConfig) as BridgeConfig;
const childEnv: NodeJS.ProcessEnv = { ...process.env };
delete childEnv.USINE_ANTIGRAVITY_BRIDGE_CONFIG;

const token = randomBytes(24).toString("hex");
const expectedAuth = Buffer.from(`Bearer ${token}`, "utf8");
let nextMcpId = 0;
const pendingMcp = new Map<
  number,
  {
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: { readonly code: number; readonly message: string }) => void;
  }
>();

process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

const writeOut = (line: string) => {
  if (!process.stdout.destroyed) process.stdout.write(`${line}\n`);
};

const isAuthorized = (header: string | undefined): boolean => {
  if (header === undefined) return false;
  const candidate = Buffer.from(header, "utf8");
  return candidate.length === expectedAuth.length && timingSafeEqual(candidate, expectedAuth);
};

const readBody = (
  req: IncomingMessage,
  onDone: (body: string) => void,
  onError: (error: Error) => void,
) => {
  const chunks: Array<Buffer> = [];
  let bytes = 0;
  let settled = false;
  req.on("data", (chunk: Buffer) => {
    if (settled) return;
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      settled = true;
      onError(new Error("MCP request body exceeds 4 MiB"));
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (settled) return;
    settled = true;
    onDone(Buffer.concat(chunks).toString("utf8"));
  });
  req.on("error", (error) => {
    if (settled) return;
    settled = true;
    onError(error);
  });
};

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
};

const forwardMcp = (
  group: string,
  method: string,
  params: unknown,
  res: ServerResponse,
  resolve: (value: unknown) => void,
  reject: (error: { readonly code: number; readonly message: string }) => void,
) => {
  const id = ++nextMcpId;
  pendingMcp.set(id, { resolve, reject });
  res.on("close", () => {
    pendingMcp.delete(id);
  });
  writeOut(JSON.stringify({ bridge: "mcp", id, group, method, params: params ?? {} }));
};

const server = createServer((req, res) => {
  if (!isAuthorized(req.headers.authorization)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  let group: string | undefined;
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([^/]+)$/u.exec(url.pathname);
    group = match?.[1] !== undefined ? decodeURIComponent(match[1]) : undefined;
  } catch {
    sendJson(res, 400, { error: "invalid request path" });
    return;
  }
  if (group === undefined || !config.groups.includes(group)) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" });
    res.end();
    return;
  }
  readBody(
    req,
    (body) => {
      let rpc: { id?: unknown; method?: string; params?: unknown };
      try {
        rpc = JSON.parse(body) as { id?: unknown; method?: string; params?: unknown };
      } catch {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      if (typeof rpc.method !== "string") {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          error: { code: -32600, message: "Invalid request" },
        });
        return;
      }
      // JSON-RPC notifications carry no `id` and expect 202 Accepted with no body.
      if (rpc.id === undefined) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202);
          res.end();
        }
        return;
      }
      forwardMcp(
        group,
        rpc.method,
        rpc.params,
        res,
        (result) => sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result }),
        (error) =>
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: error.code, message: error.message },
          }),
      );
    },
    (error) => sendJson(res, 400, { error: String(error) }),
  );
});

server.on("error", (error) => {
  process.stderr.write(`Antigravity MCP bridge server error: ${error.message}\n`);
  process.exit(1);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") {
    process.stderr.write("Failed to bind loopback MCP bridge port\n");
    process.exit(1);
  }
  const mcpServers = config.groups.map((group) => ({
    name: group,
    type: "http" as const,
    url: `http://127.0.0.1:${address.port}/mcp/${encodeURIComponent(group)}`,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  }));

  const child = spawn("agy", [...config.args], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stdin.on("error", () => {});

  child.stderr.on("data", (chunk: Buffer) => {
    if (!process.stderr.destroyed) process.stderr.write(chunk);
  });

  const failPending = (reason: string) => {
    for (const entry of pendingMcp.values()) entry.reject({ code: -32603, message: reason });
    pendingMcp.clear();
  };

  // Envelope every child stdout line so child output can never forge bridge control messages.
  const childOut = createInterface({ input: child.stdout, crlfDelay: Infinity });
  childOut.on("line", (line) => {
    if (line.length === 0) return;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      process.stderr.write("agy acp stdout line exceeds 4 MiB bridge limit\n");
      return;
    }
    writeOut(JSON.stringify({ bridge: "acp", line }));
  });

  const stdinLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdinLines.on("line", (line) => {
    if (line.length === 0) return;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      process.stderr.write("Bridge stdin line exceeds 4 MiB limit\n");
      return;
    }
    try {
      const parsed = JSON.parse(line) as {
        bridge?: string;
        id?: number;
        result?: unknown;
        error?: string;
        errorCode?: number;
      };
      if (parsed.bridge === "mcp-reply" && typeof parsed.id === "number") {
        const entry = pendingMcp.get(parsed.id);
        if (entry !== undefined) {
          pendingMcp.delete(parsed.id);
          if (parsed.error !== undefined) {
            entry.reject({
              code: typeof parsed.errorCode === "number" ? parsed.errorCode : -32603,
              message: parsed.error,
            });
          } else {
            entry.resolve(parsed.result);
          }
        }
        return;
      }
    } catch {
      // Non-bridge lines pass straight through to `agy acp`.
    }
    if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
  });

  stdinLines.on("close", () => {
    failPending("Bridge stdin closed");
    server.close();
    if (!child.stdin.destroyed) child.stdin.end();
  });

  const finish = (exitCode: number) => {
    failPending("agy acp exited");
    server.close();
    process.stdout.write("", () => process.exit(exitCode));
  };

  child.on("error", (error) => {
    process.stderr.write(`agy acp spawn failed: ${error.message}\n`);
    finish(1);
  });

  child.on("close", (code, signal) => {
    const signalCode = signal !== null ? 128 + (constants.signals[signal] ?? 1) : 0;
    finish(code ?? signalCode);
  });

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  writeOut(JSON.stringify({ bridge: "ready", mcpServers }));
});

// A stand-in for the Codex CLI on a member's computer. It speaks the app-server protocol, answers
// every turn with "Nothing.", and appends its own arguments and each request that it gets to
// `codex.jsonl` in its home folder. `layers.json` there has the layers of its configuration.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { argv, env, exit, stdin, stdout } from "node:process";
import { createInterface } from "node:readline";

if (argv.includes("--version")) {
  stdout.write("codex-cli 0.177.1\n");
  exit(0);
}

const log = (entry) => appendFileSync(join(env.HOME, "codex.jsonl"), `${JSON.stringify(entry)}\n`);
const send = (message) => stdout.write(`${JSON.stringify(message)}\n`);
const model = "gpt-6-astra";
const layers = join(env.HOME, "layers.json");
const thread = { thread: { id: "thread-1", turns: [] }, model, modelProvider: "openai" };
const responses = {
  "account/read": { account: { type: "chatgpt", planType: "plus" }, requiresOpenaiAuth: true },
  "config/read": {
    config: { mcp_servers: { "team.files": { command: "files" }, other: { command: "other" } } },
    layers: existsSync(layers) ? JSON.parse(readFileSync(layers, "utf8")) : [],
  },
  "model/list": { data: [{ id: model, model }], nextCursor: null },
  "thread/start": thread,
  "thread/resume": thread,
  "turn/start": { turn: { id: "turn-1" } },
};

log({ launch: argv.slice(2) });
createInterface({ input: stdin })
  .on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    log({ method, params });
    send({ id, result: responses[method] ?? {} });
    if (method !== "turn/start") return;
    const turn = { threadId: "thread-1", turnId: "turn-1" };
    const item = { type: "agentMessage", id: "message-1", text: "Nothing." };
    send({ method: "item/completed", params: { ...turn, item } });
    const completed = { id: "turn-1", status: "completed", error: null };
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: completed } });
  })
  .on("close", () => exit(0));

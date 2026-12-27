// A stand-in for the Codex CLI on a member's computer, signed in with a ChatGPT plan: the one in the
// file `plan` in its home folder, or else `plus`. It speaks the
// app-server protocol, and appends each start, thread, turn, and tool result to `codex.log` in its
// home folder. A message asks for what it does: `CALL <tool> <json>` calls a tool, `READ <file>`
// answers with a file of the working directory, `ATTACHED` with the turn's attachment, `HOME` runs a
// command on the home folder and answers with its real path, `WAIT` never answers, and `LIMIT` reaches
// the plan's usage limit. It has no saved thread while the file `forgotten` is in its home folder.
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = (entry) =>
  appendFileSync(join(process.env.HOME, "codex.log"), `${JSON.stringify(entry)}\n`);
const model = "gpt-6-astra";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.164.0");
  process.exit(0);
}

const environment = Object.keys(process.env).sort();
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
const waiting = new Map();
let calls = 0;
let turns = 0;
let cwd = process.cwd();

const callTool = (threadId, turnId, tool, input) =>
  new Promise((resolve) => {
    calls += 1;
    waiting.set(`call-${calls}`, resolve);
    send({
      id: `call-${calls}`,
      method: "item/tool/call",
      params: {
        threadId,
        turnId,
        callId: `call-${calls}`,
        namespace: "usine",
        tool,
        arguments: input,
      },
    });
  });

const runTurn = async (threadId, turnId, prompt) => {
  // A new session's prompt starts with the earlier messages, which ask for nothing any more.
  const text = prompt.split("</usine-earlier-messages>").at(-1);
  const complete = (turn) =>
    notify("turn/completed", { threadId, turn: { id: turnId, error: null, ...turn } });
  if (text.includes("WAIT")) return;
  if (text.includes("LIMIT")) {
    const error = {
      message: "You've hit your usage limit.",
      codexErrorInfo: "usageLimitExceeded",
      additionalDetails: null,
    };
    notify("account/rateLimits/updated", {
      rateLimits: {
        limitId: "codex",
        limitName: null,
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: null,
      },
    });
    notify("error", { threadId, turnId, error, willRetry: false });
    complete({ status: "failed", error });
    return;
  }
  const call = /CALL (\w+) (\{.*\})/u.exec(text);
  let answer = "Nothing waits for you.";
  if (call !== null) {
    const result = await callTool(threadId, turnId, call[1], JSON.parse(call[2]));
    log({ tool: call[1], result });
    answer = "I asked for your permission.";
  }
  const file = /READ (\S+)/u.exec(text);
  if (file !== null) answer = readFileSync(join(cwd, file[1]), "utf8");
  if (text.includes("ATTACHED")) {
    const directory = join(cwd, ".usine-attachments");
    answer = readFileSync(join(directory, readdirSync(directory)[0]), "utf8");
  }
  if (text.includes("HOME")) {
    const file = join(process.env.HOME, "notes.md");
    const real = join(realpathSync(process.env.HOME), "notes.md");
    const item = { type: "commandExecution", id: `command-${turnId}`, command: `ls ${file}`, cwd };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    notify("item/completed", {
      threadId,
      turnId,
      item: { ...item, status: "completed", aggregatedOutput: `${real}\n`, exitCode: 0 },
    });
    answer = `The notes are in ${real}.`;
  }
  notify("thread/tokenUsage/updated", {
    threadId,
    turnId,
    tokenUsage: {
      total: {
        totalTokens: 1200,
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 200,
        reasoningOutputTokens: 0,
      },
      last: {
        totalTokens: 1200,
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 200,
        reasoningOutputTokens: 0,
      },
      modelContextWindow: 258400,
    },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: { type: "agentMessage", id: `message-${turnId}`, text: answer },
  });
  complete({ status: "completed" });
};

const planType = () => {
  const file = join(process.env.HOME, "plan");
  return existsSync(file) ? readFileSync(file, "utf8") : "plus";
};

const respond = (method, params) => {
  switch (method) {
    case "account/read":
      return {
        account: { type: "chatgpt", planType: planType(), email: "ada@example.com" },
        requiresOpenaiAuth: true,
      };
    case "model/list":
      return { data: [{ id: model, model, displayName: "GPT-6 Astra" }], nextCursor: null };
    case "config/read":
      return { config: {}, layers: [] };
    case "thread/start":
    case "thread/resume": {
      const id = params.threadId ?? `thread-${process.pid}`;
      cwd = params.cwd;
      log({ thread: method, id, sandbox: params.sandbox, environment, pid: process.pid });
      return { thread: { id, turns: [] }, model, modelProvider: "openai" };
    }
    case "turn/start": {
      turns += 1;
      const turnId = `turn-${process.pid}-${turns}`;
      const text = params.input.map((part) => part.text ?? "").join("\n");
      log({ prompt: text, sandboxPolicy: params.sandboxPolicy });
      setImmediate(() => runTurn(params.threadId, turnId, text));
      return { turn: { id: turnId } };
    }
    default:
      return {};
  }
};

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === undefined) waiting.get(id)?.(result);
    else if (method === "thread/resume" && existsSync(join(process.env.HOME, "forgotten")))
      send({
        id,
        error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` },
      });
    else if (id !== undefined) send({ id, result: respond(method, params) });
  })
  .on("close", () => process.exit(0));

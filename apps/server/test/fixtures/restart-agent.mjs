#!/usr/bin/env node
// A stand-in for Claude Code whose turn a server restart interrupts. It speaks the stream-json
// protocol, and keeps its files in `USINE_RESTART_TEST`: the plan it follows in `plan.json`, and a
// line of `agent.jsonl` for each start and each message. A new session leaves uncommitted work in
// the checkout, then stops where the plan says. A resumed session commits that work, pushes it, and
// returns, unless the plan has more restarts.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("2.1.300 (Claude Code)");
  process.exit(0);
}

if (process.argv.slice(2, 4).join(" ") === "auth status") {
  console.log(
    JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }),
  );
  process.exit(0);
}

const root = process.env.USINE_RESTART_TEST;
const { phase, restarts } = JSON.parse(readFileSync(join(root, "plan.json"), "utf8"));
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0
    ? args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
    : args[index + 1];
};
const resumed = option("--resume");
const sessionId = resumed ?? option("--session-id");
const saved = join(process.env.HOME, ".claude", "projects", "restart", `${sessionId}.jsonl`);
if (resumed !== undefined && !existsSync(saved)) throw new Error("No conversation found");

const log = (entry) => appendFileSync(join(root, "agent.jsonl"), `${JSON.stringify(entry)}\n`);
log({ started: sessionId, resumed: resumed !== undefined });

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let messages = 0;
let readMessage;
let answers = 0;
const say = (content) => {
  answers += 1;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const id = `${process.pid}-${answers}`;
  // The names of the messages that started the turn are usine's receipt for them.
  send({
    type: "assistant",
    message: { id, usage, content: [content] },
    user_message_uuids: [readMessage],
  });
};
const run = (command, background) =>
  say({
    type: "tool_use",
    id: `tool-${process.pid}`,
    name: "Bash",
    input: { command, run_in_background: background },
  });
const answer = (result) => {
  send({
    type: "result",
    subtype: "success",
    result,
    num_turns: 1,
    user_message_uuids: [readMessage],
  });
  send({ type: "system", subtype: "session_state_changed", state: "idle" });
};
const git = (...command) => execFileSync("git", command, { stdio: "pipe" });

const start = () => {
  writeFileSync("work.txt", "written before the restart\n");
  switch (phase) {
    case "a model turn":
      return say({ type: "text", text: "I read the code." });
    case "a foreground command":
      spawn("sleep", ["600"], { stdio: "ignore" });
      return run("sleep 600", false);
    case "a background command":
      spawn("sleep", ["600"], { stdio: "ignore" });
      run("sleep 600", true);
      send({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "task-1", task_type: "local_bash", description: "sleep 600" }],
      });
      return answer("I wait for the command.");
    case "between turns":
      return messages === 1
        ? say({ type: "text", text: "I read the code." })
        : answer("The work is ready to push.");
  }
};

const resume = async () => {
  const starts = readFileSync(join(root, "agent.jsonl"), "utf8").match(/"started"/gu).length;
  // Claude Code first reports the background command that its lost process ran, without a turn.
  if (phase === "a background command") {
    send({
      type: "result",
      subtype: "success",
      result: "",
      num_turns: 0,
      origin: { kind: "task-notification" },
    });
    send({ type: "system", subtype: "session_state_changed", state: "idle" });
  }
  // As long as a short model turn, in which usine can end the session on an earlier answer.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  say({ type: "text", text: "I check the checkout." });
  if (starts <= restarts) return;
  statSync("work.txt");
  // Without a tool call, the answer would only reply to the operator, and usine asks for one more.
  run("git push", false);
  git("add", "work.txt");
  git("commit", "-m", "Finish the work");
  git("push", "origin", "HEAD:refs/heads/restart-test");
  answer("I pushed the work.");
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    const response = {
      commands: [],
      models: [{ value: "claude-sonnet-4-6" }],
      account: { apiKeySource: "oauth" },
    };
    send({
      type: "control_response",
      response: { subtype: "success", request_id: message.request_id, response },
    });
    return;
  }
  if (message.type !== "user") return;
  const { content } = message.message;
  const text = Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : content;
  messages += 1;
  readMessage = message.uuid;
  log({ message: text });
  mkdirSync(dirname(saved), { recursive: true });
  appendFileSync(saved, `${line}\n`);
  send({ type: "system", subtype: "init", session_id: sessionId });
  if (resumed === undefined) start();
  else void resume();
});

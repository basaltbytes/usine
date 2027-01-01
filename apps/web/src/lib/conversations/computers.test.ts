import { ConversationStatusView } from "@usine/api/conversation";
import { Effort, Harness } from "@usine/core/agent/brain";
import { modelCatalog } from "@usine/core/agent/model-catalog";
import { instancePlace, type Place, RanOn } from "@usine/core/computer";
import { TurnState } from "@usine/core/conversation";
import { DateTime, Schema } from "effect";
import { assert, expect, it } from "vitest";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the sentences.
import cases from "../../../../../packages/api/test/fixtures/computer-sentences.json" with { type: "json" };
import {
  type BrainChoice,
  changedBrain,
  computerDetail,
  firstPlace,
  onComputer,
  instanceDetail,
  listedLine,
  ranOnLabel,
  turnNotice,
} from "./computers";
import { ada, computerView, computerWith, onLaptop } from "./fixture";

const decodeState = Schema.decodeUnknownSync(TurnState.pipe(Schema.toCodecJson));
const decodeRanOn = Schema.decodeUnknownSync(RanOn);
const decodeStatus = Schema.decodeUnknownSync(ConversationStatusView);

// The desktop app reads the same cases in `conversations/computers.rs`, so both say the same.
it.each(cases.turns)("says that a turn $name", ({ place, state, line, actions }) => {
  const at: Place = place === "computer" ? onLaptop(ada) : instancePlace;
  const notice = turnNotice({ place: at, state: decodeState(state) }, new Date(cases.now), "UTC");
  expect(notice).toEqual({ line, actions });
});

it.each(cases.ranOn)("says $line", ({ ranOn, line }) => {
  expect(ranOnLabel(decodeRanOn(ranOn))).toBe(line);
});

it.each(cases.listed)("lists a computer as $shows", ({ connected, line, lastSeen, shows }) => {
  const computer = { connected, line, lastSeen: DateTime.makeUnsafe(lastSeen) };
  expect(listedLine(computer, Date.parse(cases.now))).toBe(shows);
});

it("says what the server says about a computer, or about its chosen agent", () => {
  expect(computerDetail(computerView)).toEqual({
    line: "Claude Code · Claude Max",
    available: true,
  });
  expect(computerDetail(computerView, Harness.make("codex"))).toEqual({
    line: "Codex · ChatGPT Plus",
    available: true,
  });
  const away = computerWith({ connected: false });
  expect(computerDetail(away, Harness.make("codex"))).toEqual({
    line: "Not connected",
    available: false,
  });
});

it("runs only the agents that the server calls available", () => {
  const [claude, codex] = computerView.harnesses;
  assert(claude !== undefined && codex !== undefined);
  const refused = { ...claude, available: false, line: "Update required" };
  expect(onComputer(modelCatalog, { ...computerView, harnesses: [refused, codex] })).toMatchObject({
    brain: { harness: "codex" },
  });
  expect(onComputer(modelCatalog, { ...computerView, harnesses: [refused] })).toBeUndefined();
});

// Catches a model that the member entered and that a computer replaces with one of its report, and
// a model of another agent.
it("keeps a model that the report doesn't list with its agent only", () => {
  const typed = { harness: "codex", model: "gpt-next" };
  const place = onComputer(modelCatalog, computerView, typed);
  assert(place !== undefined);
  expect(place).toMatchObject({ brain: typed });
  const change = (next: BrainChoice) =>
    onComputer(modelCatalog, computerView, changedBrain(place, next));
  expect(change({ effort: Effort.make("high") })).toMatchObject({
    brain: { ...typed, effort: "high" },
  });
  expect(change({ harness: "claude" })).toMatchObject({
    brain: { harness: "claude", model: "claude-opus-5-6" },
  });
  const [claude] = computerView.harnesses;
  assert(claude !== undefined);
  expect(onComputer(modelCatalog, { ...computerView, harnesses: [claude] }, typed)).toMatchObject({
    brain: { harness: "claude", model: "claude-opus-5-6" },
  });
});

it.each(cases.instance)(
  "says '$line' about the instance",
  ({ state, refusal, line, available }) => {
    const status = decodeStatus({ state, reason: null, placement: null, tools: null, refusal });
    expect(instanceDetail(status)).toEqual({ line, available });
  },
);

it("starts a conversation on a computer only when the instance can't run it", () => {
  const status = (state: "ready" | "setup-required") =>
    instanceDetail(
      decodeStatus({ state, reason: null, placement: null, tools: null, refusal: null }),
    );
  const away = computerWith({ connected: false });
  expect(firstPlace(modelCatalog, status("ready"), [computerView])).toEqual(instancePlace);
  expect(firstPlace(modelCatalog, status("setup-required"), [away])).toEqual(instancePlace);
  expect(firstPlace(modelCatalog, status("setup-required"), [away, computerView])).toMatchObject({
    _tag: "Computer",
    brain: { harness: "claude", model: "claude-opus-5-6", effort: "medium" },
  });
});

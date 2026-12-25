import { ConversationStatusView } from "@usine/api/conversation";
import { HarnessReports, instancePlace, type Place, RanOn } from "@usine/core/computer";
import { TurnState } from "@usine/core/conversation";
import { Schema } from "effect";
import { expect, it } from "vitest";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the sentences.
import cases from "../../../../../packages/api/test/fixtures/computer-sentences.json" with { type: "json" };
import {
  type Computer,
  computerDetail,
  firstPlace,
  instanceDetail,
  ranOnLabel,
  turnNotice,
} from "./computers";
import { ada, computerView, onLaptop } from "./fixture";

const decodeState = Schema.decodeUnknownSync(TurnState.pipe(Schema.toCodecJson));
const decodeRanOn = Schema.decodeUnknownSync(RanOn);
const decodeHarnesses = Schema.decodeUnknownSync(HarnessReports);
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

it.each(cases.computers)(
  "says $line about a computer",
  ({ connected, harnesses, line, available }) => {
    const computer = { ...computerView, connected, harnesses: decodeHarnesses(harnesses) };
    expect(computerDetail(computer)).toEqual({ line, available });
  },
);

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
  const away: Computer = { ...computerView, connected: false };
  expect(firstPlace(status("ready"), [computerView])).toEqual(instancePlace);
  expect(firstPlace(status("setup-required"), [away])).toEqual(instancePlace);
  expect(firstPlace(status("setup-required"), [away, computerView])).toMatchObject({
    _tag: "Computer",
    brain: { harness: "claude", model: "claude-opus-5-6", effort: "medium" },
  });
});

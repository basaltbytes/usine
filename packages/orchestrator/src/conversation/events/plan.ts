import { MessageBody } from "@usine/core/conversation";
import { jsonKey } from "@usine/core/json-key";
import { Option } from "effect";
import type { MatchRecord, Subscription } from "./events.ts";

interface Candidate {
  readonly key: string;
  readonly value: MatchRecord;
  readonly subscription: Subscription;
}

export interface EventMessage extends Pick<MatchRecord, "kind" | "reference"> {
  readonly subscription: Subscription;
  readonly body: MessageBody;
}

export const groupMatches = (
  matches: ReadonlyArray<{
    readonly key: string;
    readonly value: MatchRecord;
    readonly suppressed: boolean;
  }>,
  active: ReadonlyArray<Subscription>,
) => {
  const groups = new Map<string, Array<Candidate>>();
  const discarded: Array<{ key: string; reason: string }> = [];
  for (const { key, value, suppressed } of matches) {
    const subscription = active.find(
      ({ rule, revision }) => rule.name === value.rule && revision === value.revision,
    );
    if (suppressed || subscription === undefined) {
      discarded.push({
        key,
        reason: suppressed ? "supervisor call" : "rule paused, changed or inactive",
      });
      continue;
    }
    const {
      rule: { scope },
      saver,
    } = subscription;
    const groupKey = jsonKey([
      value.kind,
      value.reference,
      scope._tag,
      scope._tag === "Project" ? scope.project : null,
      saver.member.id,
      saver.credential._tag === "PostedWithToken" ? saver.credential.tokenId : null,
    ]);
    const group = groups.get(groupKey) ?? [];
    group.push({ key, value, subscription });
    groups.set(groupKey, group);
  }
  return { groups: groups.values(), discarded };
};

export const planMessage = (
  group: ReadonlyArray<Candidate & { readonly cycles: number }>,
  count: number,
  limit: Option.Option<number>,
) => {
  const discarded: Array<{ key: string; reason: string }> = [];
  const selected: Array<Candidate> = [];
  const summaries = new Map<string, number>();
  for (const candidate of group) {
    const {
      key,
      cycles,
      value,
      subscription: { rule },
    } = candidate;
    if (cycles >= rule.maxCycles) {
      discarded.push({ key, reason: "item cycle budget exhausted" });
      continue;
    }
    if (Option.exists(limit, (max) => count >= max)) {
      discarded.push({ key, reason: "daily supervisor turn cap reached" });
      continue;
    }
    selected.push(candidate);
    const summary = `Supervisor rule ${rule.name} (${value.description})\n\n${rule.instruction}`;
    summaries.set(summary, (summaries.get(summary) ?? 0) + 1);
  }
  const message = Option.map(
    Option.fromUndefinedOr(selected[0]),
    ({ subscription, value }): EventMessage => ({
      kind: value.kind,
      reference: value.reference,
      subscription,
      body: MessageBody.make(
        Array.from(summaries, ([summary, n]) =>
          n > 1 ? `${n} matches for ${summary}` : summary,
        ).join("\n\n"),
      ),
    }),
  );
  return { message, selected, discarded };
};

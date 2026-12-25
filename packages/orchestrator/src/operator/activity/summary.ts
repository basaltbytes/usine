import type { ActivityActor, ActivityEvent } from "@usine/core/activity";
import type { LoopName } from "@usine/core/loop";
import { Option } from "effect";

interface ActivitySubject {
  readonly actor: Option.Option<ActivityActor>;
  readonly loop: Option.Option<LoopName>;
  /** The number of the event's issue or pull request. */
  readonly number: Option.Option<number>;
}

/** Returns the event in one plain sentence, such as `implement failed on #142`. */
export const activitySummary = (event: ActivityEvent, subject: ActivitySubject): string => {
  const actor = Option.map(subject.actor, ({ name }) => name);
  const loop = Option.getOrElse(subject.loop, () => "A loop");
  const item = Option.match(subject.number, {
    onNone: () => "the item",
    onSome: (number) => `#${number}`,
  });
  // A run of a schedule has no issue or pull request.
  const onItem = Option.match(subject.number, {
    onNone: () => "",
    onSome: (number) => ` on #${number}`,
  });
  const by = (active: (name: string) => string, passive: string) =>
    Option.match(actor, { onNone: () => passive, onSome: active });
  const member = Option.flatMap(subject.actor, ({ kind, name }) =>
    kind === "member" ? Option.some(name) : Option.none(),
  );

  switch (event.type) {
    case "run.opened": {
      const opened = Option.match(member, {
        onNone: () => `${loop} opened a run${onItem}`,
        onSome: (name) => `${name} ran ${loop} again${onItem}`,
      });
      return event.details.approval ? `${opened}, which waits for approval` : opened;
    }
    case "run.approved":
      return by((name) => `${name} approved ${loop}${onItem}`, `${loop} was approved${onItem}`);
    case "run.retried": {
      const how = event.details.edited ? " with changes" : "";
      return by(
        (name) => `${name} retried ${loop}${onItem}${how}`,
        `${loop} was retried${onItem}${how}`,
      );
    }
    case "run.failure-resolved":
      return by(
        (name) => `${name} resolved the failure of ${loop}${onItem}`,
        `The failure of ${loop}${onItem} was resolved`,
      );
    case "run.waiting-for-checks":
      return `${loop} waits for the checks of #${event.details.pullRequest}`;
    case "run.closed": {
      const { state, outcome } = event.details;
      switch (state) {
        case "Succeeded":
          return `${loop} succeeded${onItem}${outcome === null ? "" : ` with outcome ${outcome}`}`;
        case "Failed":
          return `${loop} failed${onItem}`;
        case "HandedOff":
          return `${loop} handed its failed checks${onItem} to a fix run`;
        case "Canceled":
          return Option.match(member, {
            onNone: () => `${loop} was canceled${onItem}`,
            onSome: (name) => `${name} canceled ${loop}${onItem}`,
          });
      }
    }
    case "attempt.started":
      return `Attempt ${event.details.number} of ${loop} started${onItem}`;
    case "attempt.failed":
      return `Attempt ${event.details.number} of ${loop} failed${onItem}`;
    case "checks.passed":
      return `Checks passed${onItem}`;
    case "checks.failed":
      return `Checks failed${onItem}`;
    case "labels.changed": {
      const { added, removed } = event.details;
      const changes = [
        ...(added.length === 0 ? [] : [`added ${added.join(", ")}`]),
        ...(removed.length === 0 ? [] : [`removed ${removed.join(", ")}`]),
      ];
      return by(
        (name) => `${name} ${changes.join(" and ")}${onItem}`,
        `Labels changed${onItem}: ${changes.join("; ")}`,
      );
    }
    case "item.moved": {
      const lanes = `from ${event.details.fromLane} to ${event.details.toLane}`;
      return by((name) => `${name} moved ${item} ${lanes}`, `${item} moved ${lanes}`);
    }
    case "item.opened":
      return by((name) => `${name} opened ${item}`, `${item} was opened`);
    case "item.closed":
      return by((name) => `${name} closed ${item}`, `${item} was closed`);
    case "item.reopened":
      return by((name) => `${name} reopened ${item}`, `${item} was reopened`);
    case "item.merged":
      return by((name) => `${name} merged ${item}`, `${item} was merged`);
    case "item.reviewed": {
      const { state } = event.details;
      const passive = state === "approved" ? "was approved" : "got a request for changes";
      const active = state === "approved" ? "approved" : "requested changes on";
      return by((name) => `${name} ${active} ${item}`, `${item} ${passive}`);
    }
    case "loop.paused":
      return by((name) => `${name} paused ${loop}`, `${loop} was paused`);
    case "loop.resumed":
      return by((name) => `${name} resumed ${loop}`, `${loop} was resumed`);
  }
};

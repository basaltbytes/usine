import { Result } from "effect";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { parseOutcome, type OutcomeProblem } from "~/features/configuration/lib/flow/edits";
import type { FlowLoop, FlowOutcome } from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { useFlow } from "./context";

type OutcomeFormProps = {
  readonly loop: FlowLoop;
  /** The outcome to rename or describe again, or `null` for a new one. */
  readonly current: FlowOutcome | null;
  readonly close: () => void;
};

/** Names an outcome and says when the agent picks it. The outcome needs both. */
export const OutcomeForm = ({ loop, current, close }: OutcomeFormProps) => {
  const { edit } = useFlow();
  const [name, setName] = useState(current?.name ?? "");
  const [when, setWhen] = useState(current?.when ?? "");
  const [problem, setProblem] = useState<OutcomeProblem | null>(null);
  const nameProblemId = useId();
  const whenProblemId = useId();
  const nameProblem = problem === "name" || problem === "taken" ? problem : null;
  return (
    <form
      noValidate
      className="flex flex-col gap-2 rounded-md border border-border p-2.5"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Escape leaves the form, not the panel around it.
        event.stopPropagation();
        close();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = parseOutcome(loop, { name, when }, current?.name ?? null);
        if (Result.isFailure(parsed)) {
          setProblem(parsed.failure);
          return;
        }
        const outcome = parsed.success;
        if (current === null) edit(loop.name, { _tag: "AddOutcome", outcome });
        else {
          if (outcome.name !== current.name)
            edit(loop.name, { _tag: "RenameOutcome", name: current.name, to: outcome.name });
          if (outcome.when !== current.when)
            edit(loop.name, { _tag: "DescribeOutcome", name: outcome.name, when: outcome.when });
        }
        close();
      }}
    >
      <Label className="flex flex-col items-start">
        {flowCopy.outcome.name}
        <Input
          autoFocus
          value={name}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={nameProblem !== null}
          aria-describedby={nameProblem === null ? undefined : nameProblemId}
          onChange={(event) => setName(event.target.value)}
        />
      </Label>
      {nameProblem !== null && (
        <p id={nameProblemId} className="text-xs text-destructive">
          {flowCopy.outcome.problems[nameProblem]}
        </p>
      )}
      <Label className="flex flex-col items-start">
        {flowCopy.outcome.when}
        <Textarea
          value={when}
          aria-invalid={problem === "when"}
          aria-describedby={problem === "when" ? whenProblemId : undefined}
          onChange={(event) => setWhen(event.target.value)}
        />
      </Label>
      {problem === "when" && (
        <p id={whenProblemId} className="text-xs text-destructive">
          {flowCopy.outcome.problems.when}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm">
          {current === null ? flowCopy.outcome.add : flowCopy.outcome.done}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={close}>
          {flowCopy.outcome.cancel}
        </Button>
      </div>
    </form>
  );
};

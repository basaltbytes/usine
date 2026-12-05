import { ArrowSquareOutIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { AgentBrain } from "~/components/agent-brain";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { useShowsView } from "~/hooks/use-web-pages";
import {
  messagesAt,
  useFlow,
  type FlowAgent,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { Field } from "./field";

const copy = flowCopy.drawer;

type AgentChoiceProps = { readonly agent: FlowAgent };

/** An agent as one line: its name, its harness's mark, and its model. */
const AgentChoice = ({ agent }: AgentChoiceProps) => (
  <span className="flex min-w-0 items-center gap-2">
    <span className="shrink-0">{agent.name}</span>
    {agent.brain !== null && <AgentBrain brain={agent.brain} className="text-muted-foreground" />}
  </span>
);

type AgentFieldProps = {
  readonly entry: ShownLoop;
  /** The roster's agents, to choose from. */
  readonly roster: ReadonlyArray<FlowAgent>;
  readonly problems: ReadonlyArray<FormProblem>;
};

/** The agent: who runs the loop, on what brain, with a link to edit the agent itself. */
export const AgentField = ({ entry, roster, problems }: AgentFieldProps) => {
  const { editable, setField } = useFlow();
  const agent = roster.find(({ name }) => name === entry.agent.name);
  // The essential pages hide the agent pages.
  const linked = useShowsView("configuration");
  return (
    <Field label={copy.agent} problems={messagesAt(problems, "agent")}>
      {(id) => (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {editable ? (
              <Select<string>
                value={entry.agent.name}
                onValueChange={(next) => {
                  if (next !== null) setField(entry.loop.name, "agent", next);
                }}
                items={[
                  ...(agent === undefined
                    ? [{ value: entry.agent.name, label: copy.notInRoster(entry.agent.name) }]
                    : []),
                  ...roster.map((member) => ({
                    value: member.name,
                    label: <AgentChoice agent={member} />,
                  })),
                ]}
              >
                <SelectTrigger id={id} className="min-w-0 flex-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {agent === undefined && (
                    <SelectItem value={entry.agent.name}>
                      {copy.notInRoster(entry.agent.name)}
                    </SelectItem>
                  )}
                  {roster.map((member) => (
                    <SelectItem key={member.name} value={member.name} label={member.name}>
                      <AgentChoice agent={member} />
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p id={id} className="min-w-0 flex-1 text-sm">
                <AgentChoice agent={agent ?? entry.agent} />
              </p>
            )}
            {editable && linked && agent !== undefined && (
              <Link
                to="/configuration/agents/$agent"
                params={{ agent: agent.name }}
                className="flex min-h-7 shrink-0 items-center gap-1 rounded-sm px-1 text-xs text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
              >
                {copy.editAgent}
                <ArrowSquareOutIcon aria-hidden className="size-3" />
              </Link>
            )}
          </div>
          {agent === undefined && (
            <p className="flex items-center gap-1.5 text-xs text-needs-you">
              <WarningCircleIcon aria-hidden className="size-3.5 shrink-0" />
              {copy.missingAgent(entry.agent.name)}
            </p>
          )}
        </div>
      )}
    </Field>
  );
};

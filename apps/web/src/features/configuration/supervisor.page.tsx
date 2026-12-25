import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { sentence } from "@usine/api/computer/sentences";
import { ComputerName } from "@usine/core/computer";
import { DateTime, Schema } from "effect";
import { type FormEvent, useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { ErrorAlert } from "~/components/error-alert";
import { TextTooltip } from "~/components/text-tooltip";
import { TwoStepButton } from "~/components/two-step-button";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "~/components/ui/item";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { useNow } from "~/hooks/use-now";
import { computerApi, rejectionMessage } from "~/lib/api";
import { type Computer, computerDetail } from "~/lib/conversations/computers";
import { computersQuery } from "~/lib/conversations/queries";
import { computersCopy } from "~/lib/conversations/strings";
import { agoLabel, timestampLabel } from "~/lib/strings";

const isName = Schema.is(ComputerName);

type RenameFormProps = {
  readonly computer: Computer;
  readonly pending: boolean;
  readonly save: (name: ComputerName) => void;
  readonly cancel: () => void;
};

const RenameForm = ({ computer, pending, save, cancel }: RenameFormProps) => {
  const [name, setName] = useState<string>(computer.name);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = name.trim();
    if (isName(typed)) save(typed);
  };
  return (
    <form onSubmit={submit} className="flex w-full flex-wrap items-center gap-2">
      <Input
        autoFocus
        aria-label={computersCopy.name}
        className="min-w-0 flex-1"
        maxLength={100}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={pending || !isName(name.trim())}>
        {computersCopy.save}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={cancel}>
        {sentence("cancel")}
      </Button>
    </form>
  );
};

type ComputerRowProps = { readonly computer: Computer; readonly now: number };

const ComputerRow = ({ computer, now }: ComputerRowProps) => {
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const params = { computer: computer.id };
  const onSettled = () => queryClient.invalidateQueries({ queryKey: computersQuery().queryKey });
  const rename = useMutation({
    mutationFn: (name: ComputerName) =>
      computerApi((client) => client.renameComputer({ params, payload: { name } })),
    onSuccess: () => setRenaming(false),
    onSettled,
  });
  const remove = useMutation({
    mutationFn: () => computerApi((client) => client.removeComputer({ params })),
    onSettled,
  });
  const seen = DateTime.formatIso(computer.lastSeen);
  const failed = rename.error ?? remove.error;
  return (
    <Item render={<li />} variant="outline" className="flex-wrap">
      {renaming ? (
        <RenameForm
          computer={computer}
          pending={rename.isPending}
          save={rename.mutate}
          cancel={() => setRenaming(false)}
        />
      ) : (
        <>
          <ItemContent>
            <ItemTitle>{computer.name}</ItemTitle>
            <ItemDescription>
              {computer.connected ? (
                `${sentence("connected")} · ${computerDetail(computer).line}`
              ) : (
                <TextTooltip text={timestampLabel(seen)}>
                  <time dateTime={seen}>{sentence("lastSeen", { time: agoLabel(seen, now) })}</time>
                </TextTooltip>
              )}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <CommandButton
              command={`${sentence("rename")} · ${computer.name}`}
              size="sm"
              variant="ghost"
              onClick={() => setRenaming(true)}
            >
              {sentence("rename")}
            </CommandButton>
            <TwoStepButton
              label={sentence("remove")}
              keepLabel={computersCopy.keep}
              confirmLabel={computersCopy.confirmRemove}
              pending={remove.isPending}
              confirm={remove.mutate}
            />
          </ItemActions>
        </>
      )}
      {failed !== null && <ErrorAlert message={rejectionMessage(failed)} />}
    </Item>
  );
};

/** The signed-in member's computers, which run their conversations with the supervisor. */
export const SupervisorPage = () => {
  const { data } = useSuspenseQuery(computersQuery());
  const now = useNow(60_000);
  return (
    <ConfigurationPage title={sentence("computers")}>
      <div className="space-y-4">
        {data.computers.length > 0 && (
          <ul aria-label={sentence("computers")} className="space-y-2">
            {data.computers.map((computer) => (
              <ComputerRow key={computer.id} computer={computer} now={now} />
            ))}
          </ul>
        )}
        <p className="text-sm text-muted-foreground">{sentence("noComputers")}</p>
      </div>
    </ConfigurationPage>
  );
};

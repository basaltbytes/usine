import { PlusIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BoardLaneView, CreateIssuePayload } from "@usine/api/board";
import type { ProjectId } from "@usine/core/project";
import type { RepositoryName } from "@usine/core/repository";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { NativeSelect, NativeSelectOption } from "~/components/ui/native-select";
import { Textarea } from "~/components/ui/textarea";
import { projectQuery } from "~/features/projects/queries";
import {
  cancelIssueLabel,
  issueBodyLabel,
  issueDescription,
  issueLaneLabel,
  issueTitleLabel,
  newIssueLabel,
  publishIssueLabel,
  publishingIssueLabel,
} from "~/features/projects/strings";
import { api, rejectionMessage } from "~/lib/api";
import { noIssueLaneLabel, repositoryFilterLabel } from "~/lib/strings";

type NewIssueProps = {
  readonly project: ProjectId;
  readonly repositories: ReadonlyArray<RepositoryName>;
  readonly lanes: ReadonlyArray<BoardLaneView>;
};

export const NewIssue = ({ project, repositories, lanes }: NewIssueProps) => {
  const [open, setOpen] = useState(false);
  const cache = useQueryClient();
  const writable = lanes.filter((lane) => lane._tag === "WritableBoardLane");
  const create = useMutation({
    mutationFn: (payload: typeof CreateIssuePayload.Type) =>
      api((client) => client.createIssue({ params: { project }, payload })),
    onSuccess: async () => {
      setOpen(false);
      await cache.invalidateQueries({ queryKey: projectQuery(project).queryKey });
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (create.isPending) return;
        create.reset();
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        <PlusIcon aria-hidden="true" />
        {newIssueLabel}
      </DialogTrigger>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        showCloseButton={!create.isPending}
      >
        <DialogHeader>
          <DialogTitle>{newIssueLabel}</DialogTitle>
          <DialogDescription>{issueDescription}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            const repository = repositories.find((name) => name === fields.get("repository"));
            const toLane = writable.find(({ id }) => id === fields.get("lane"))?.id;
            if (repository === undefined || create.isPending) return;
            const draft = {
              repository,
              title: String(fields.get("title")),
              body: String(fields.get("body")),
            };
            create.mutate(toLane === undefined ? draft : { ...draft, toLane });
          }}
        >
          <Field>
            <FieldLabel htmlFor="issue-repository">{repositoryFilterLabel}</FieldLabel>
            <NativeSelect className="w-full" variant="form" id="issue-repository" name="repository">
              {repositories.map((name) => (
                <NativeSelectOption key={name} value={name}>
                  {name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="issue-title">{issueTitleLabel}</FieldLabel>
            <Input touch id="issue-title" name="title" required pattern=".*\S.*" />
          </Field>
          <Field>
            <FieldLabel htmlFor="issue-body">{issueBodyLabel}</FieldLabel>
            <Textarea className="min-h-32" id="issue-body" name="body" />
          </Field>
          <Field>
            <FieldLabel htmlFor="issue-lane">{issueLaneLabel}</FieldLabel>
            <NativeSelect className="w-full" variant="form" id="issue-lane" name="lane">
              <NativeSelectOption value="">{noIssueLaneLabel}</NativeSelectOption>
              {writable.map(({ id, name }) => (
                <NativeSelectOption key={id} value={id}>
                  {name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          {create.isError && <ErrorAlert message={rejectionMessage(create.error)} />}
          <DialogFooter>
            <DialogClose
              render={<Button type="button" variant="outline" disabled={create.isPending} />}
            >
              {cancelIssueLabel}
            </DialogClose>
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? publishingIssueLabel : publishIssueLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

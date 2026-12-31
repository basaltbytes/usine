import { Link, linkOptions } from "@tanstack/react-router";
import { configurationQuery } from "~/lib/configuration/queries";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { CommandButton } from "~/components/command-palette/button";
import { PageHeading } from "~/components/page";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { OperatorLogin } from "@usine/core/operator";
import { Effect, Schema } from "effect";
import { useState } from "react";
import { ButtonLink } from "~/components/button-link";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ErrorAlert } from "~/components/error-alert";
import { authApi, rejectionMessage } from "~/lib/api";
import { membersQuery } from "~/lib/members/queries";
import { gitHubIdentityQuery } from "~/lib/github-identity";
import {
  title,
  adminAccess,
  loginLabel,
  addMember,
  personalIdentityMembers,
  addBinding,
  adding,
  removeMember,
  confirmRemove,
  keepMember,
  addedBy,
  bindingsTitle,
  memberTitle,
  actionsTitle,
  noBindings,
  instanceScope,
} from "./strings";

export const MembersPage = () => {
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(membersQuery());
  const { data: configuration } = useSuspenseQuery(configurationQuery());
  // Without the identity, the form stays: the server refuses new members by itself.
  const { data: github } = useQuery(gitHubIdentityQuery());
  const [login, setLogin] = useState("");
  const [removing, setRemoving] = useState<number>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const save = async (request: () => Promise<{ readonly ok: true }>) => {
    setPending(true);
    setError(undefined);
    try {
      await request();
      setLogin("");
      setRemoving(undefined);
      await queryClient.invalidateQueries(membersQuery());
    } catch (cause) {
      setError(rejectionMessage(cause));
    }
    setPending(false);
  };
  return (
    <section className="space-y-6 p-4 md:p-5">
      <div>
        <PageHeading title={title} />
        <p className="mt-2 text-sm text-muted-foreground">{adminAccess}</p>
      </div>
      {error !== undefined && <ErrorAlert message={error} />}
      {github?.kind === "personal" ? (
        <p className="max-w-lg text-sm">{personalIdentityMembers(github.login)}</p>
      ) : (
        <form
          className="flex max-w-lg flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save(() =>
              authApi((client) =>
                Schema.decodeEffect(OperatorLogin)(login).pipe(
                  Effect.flatMap((login) => client.addMember({ payload: { login } })),
                ),
              ),
            );
          }}
        >
          <div className="min-w-48 flex-1 space-y-2">
            <Label htmlFor="member-login">{loginLabel}</Label>
            <Input
              id="member-login"
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              autoComplete="off"
              required
              maxLength={39}
            />
          </div>
          <CommandButton
            type="submit"
            command={addMember}
            disabled={pending || login.trim() === ""}
          >
            {pending ? adding : addMember}
          </CommandButton>
        </form>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{memberTitle}</TableHead>
            <TableHead scope="col">{bindingsTitle}</TableHead>
            <TableHead scope="col">
              <span className="sr-only">{actionsTitle}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.map((member) => (
            <TableRow key={member.id}>
              <TableCell className="whitespace-normal">
                <div>
                  <p className="text-sm font-medium">{member.login}</p>
                  <p className="text-xs text-muted-foreground">
                    GitHub ID: {member.id} · {addedBy} {member.addedBy} ·{" "}
                    {new Date(member.addedAt).toLocaleDateString()}
                  </p>
                </div>
              </TableCell>
              <TableCell className="whitespace-normal">
                {configuration.bindings.some((binding) => binding.member === member.id) ? (
                  <ul className="space-y-1">
                    {configuration.bindings
                      .filter((binding) => binding.member === member.id)
                      .map((binding) => (
                        <li key={binding.name}>
                          <Link
                            {...(binding.scope._tag === "Project"
                              ? linkOptions({
                                  to: "/projects/$project/access/$binding",
                                  params: { project: binding.scope.project, binding: binding.name },
                                })
                              : linkOptions({
                                  to: "/configuration/access/$binding",
                                  params: { binding: binding.name },
                                }))}
                            className="text-primary hover:underline"
                          >
                            {binding.role} ·{" "}
                            {binding.scope._tag === "Instance"
                              ? instanceScope
                              : binding.scope.project}
                          </Link>
                        </li>
                      ))}
                  </ul>
                ) : (
                  <span className="text-muted-foreground">{noBindings}</span>
                )}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap justify-end gap-2">
                  <ButtonLink
                    to="/configuration/access"
                    search={{ member: member.login }}
                    aria-label={`${addBinding} · ${member.login}`}
                    variant="outline"
                  >
                    {addBinding}
                  </ButtonLink>
                  {removing === member.id ? (
                    <>
                      <Button
                        variant="destructive"
                        disabled={pending}
                        onClick={() =>
                          void save(() =>
                            authApi((client) => client.removeMember({ params: { id: member.id } })),
                          )
                        }
                      >
                        {confirmRemove}
                      </Button>
                      <Button variant="ghost" onClick={() => setRemoving(undefined)}>
                        {keepMember}
                      </Button>
                    </>
                  ) : (
                    <CommandButton
                      command={`${removeMember} · ${member.login}`}
                      variant="ghost"
                      disabled={pending || data.length === 1}
                      onClick={() => setRemoving(member.id)}
                      aria-label={`${removeMember} ${member.login}`}
                    >
                      {removeMember}
                    </CommandButton>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
};

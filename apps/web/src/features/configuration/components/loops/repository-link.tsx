import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { RepositoryName } from "@usine/core/repository";
import { repositoryLink } from "~/features/configuration/components/repositories/link";
import { repositoryProject } from "~/features/configuration/lib/entities";
import { configurationQuery } from "~/lib/configuration/queries";
import { RepositoryMark } from "~/components/repository-mark";

type RepositoryLinkProps = { readonly repository: RepositoryName };

export const RepositoryLink = ({ repository }: RepositoryLinkProps) => {
  const { data: configuration } = useQuery(configurationQuery());
  return (
    <Link
      {...repositoryLink(repository, repositoryProject(configuration, repository)?.id)}
      className="flex w-fit items-center gap-2 text-primary hover:underline"
    >
      <RepositoryMark repository={repository} />
      {repository}
    </Link>
  );
};

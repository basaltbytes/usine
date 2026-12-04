import type { RepositoryConfigurationView } from "@usine/orchestrator/operator";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { RepositoryRow } from "~/features/configuration/components/repositories/row";

type RepositoriesTableProps = {
  readonly repositories: ReadonlyArray<RepositoryConfigurationView>;
};

/** The repositories of one project, or those without a project, each linked to its page. */
export const RepositoriesTable = ({ repositories }: RepositoriesTableProps) => (
  <div className="@container -mx-2">
    <Table>
      <TableHeader>
        <TableRow variant="static">
          <TableHead>Repository</TableHead>
          <TableHead className="hidden @2xl:table-cell">Tags</TableHead>
          <TableHead className="text-right">Lanes</TableHead>
          <TableHead>Labels</TableHead>
          <TableHead className="hidden sm:table-cell">Loops</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {repositories.map((repository) => (
          <RepositoryRow key={repository.name} repository={repository} />
        ))}
      </TableBody>
    </Table>
  </div>
);

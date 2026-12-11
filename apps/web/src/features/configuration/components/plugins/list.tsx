import type { PluginsView } from "@usine/api/configuration";
import { Link, useNavigate } from "@tanstack/react-router";
import { FillCell } from "~/components/fill-cell";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { ListEmpty } from "~/features/configuration/components/list-empty";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { emptyListCopy, plural } from "~/features/configuration/strings";
import { pluginCopy } from "./strings";
import { PluginPreflightState, PluginStatus } from "./status";
import { PluginTrust } from "./trust";

type PluginRowProps = { readonly plugin: PluginsView["plugins"][number] };

const PluginRow = ({ plugin }: PluginRowProps) => {
  const navigate = useNavigate();
  const params = { plugin: plugin.name };
  return (
    <OpeningRow open={() => void navigate({ to: "/configuration/plugins/$plugin", params })}>
      <TableCell size="roomy">
        <Link
          to="/configuration/plugins/$plugin"
          params={params}
          onClick={(event) => event.stopPropagation()}
          className={rowLinkClass}
        >
          {plugin.name}
        </Link>
      </TableCell>
      <TableCell variant="mono" className="hidden @2xl:table-cell">
        {plugin.package}
        {plugin.version !== null && `@${plugin.version}`}
      </TableCell>
      <TableCell>
        <PluginStatus plugin={plugin} />
      </TableCell>
      <FillCell className="whitespace-normal">
        <PluginPreflightState preflight={plugin.preflight} />
      </FillCell>
    </OpeningRow>
  );
};

type PluginsListProps = { readonly view: PluginsView };

/** Renders the plugins that the server loaded, refused, or failed, under what trusting one means. */
export const PluginsList = ({ view }: PluginsListProps) => (
  <ConfigurationPage
    title={pluginCopy.title}
    empty={view.plugins.length === 0}
    counts={plural(view.plugins.length, "plugin")}
  >
    <PluginTrust trust={view.trust} />
    {view.plugins.length === 0 ? (
      <ListEmpty {...emptyListCopy.plugin} />
    ) : (
      <div className="@container -mx-2">
        <Table>
          <TableHeader>
            <TableRow variant="static">
              <TableHead>{pluginCopy.plugin}</TableHead>
              <TableHead className="hidden @2xl:table-cell">{pluginCopy.package}</TableHead>
              <TableHead>{pluginCopy.status}</TableHead>
              <TableHead>{pluginCopy.lastPreflight}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {view.plugins.map((plugin) => (
              <PluginRow key={plugin.name} plugin={plugin} />
            ))}
          </TableBody>
        </Table>
      </div>
    )}
  </ConfigurationPage>
);

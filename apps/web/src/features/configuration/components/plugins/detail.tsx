import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import type { PluginManifestView, PluginsView, PluginView } from "@usine/api/configuration";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import {
  ConfigurationPage,
  DetailColumns,
  DetailSection,
  Fact,
  Facts,
  Missing,
} from "~/features/configuration/components/section";
import { entityKey } from "~/features/configuration/lib/entities";
import { pluginEntryQuery } from "~/features/configuration/queries";
import { useInstanceCan } from "~/lib/permissions";
import { NewPluginEntry } from "./entry";
import { pluginCopy } from "./strings";
import { PluginPreflight } from "./preflight";
import { PluginSettings } from "./settings";
import { PluginStatus } from "./status";
import { PluginTrust } from "./trust";

type PluginFactsProps = { readonly plugin: PluginView };

const PluginFacts = ({ plugin }: PluginFactsProps) => (
  <Facts>
    <Fact label={pluginCopy.status}>
      <PluginStatus plugin={plugin} />
    </Fact>
    <Fact label={pluginCopy.origin}>
      {plugin.bundled ? pluginCopy.bundled : pluginCopy.declared}
    </Fact>
    <Fact label={pluginCopy.package}>
      <span className="font-mono text-xs">{plugin.package}</span>
    </Fact>
    <Fact label={pluginCopy.version}>{plugin.version ?? pluginCopy.unknownVersion}</Fact>
    {plugin.level !== null && <Fact label={pluginCopy.level}>{plugin.level}</Fact>}
    {plugin.load === "Loaded" && (
      <Fact label={pluginCopy.adapter}>{plugin.adapter ?? pluginCopy.noAdapter}</Fact>
    )}
  </Facts>
);

type ManifestProps = {
  readonly name: string;
  readonly manifest: PluginManifestView;
  readonly agentOperations: PluginsView["agentOperations"];
};

/** The secrets that a plugin reads, whether each is set, and never a value. */
const Secrets = ({ manifest }: Pick<ManifestProps, "manifest">) =>
  manifest.secrets.length > 0 && (
    <DetailSection title={pluginCopy.secrets}>
      <ul className="flex flex-col gap-2">
        {manifest.secrets.map((secret) => (
          <li key={secret.id} className="flex flex-col gap-0.5">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-xs">{secret.id}</span>
              {secret.variable === null ? (
                <span className="text-muted-foreground">{pluginCopy.secretNoVariable}</span>
              ) : (
                <span className="font-mono text-xs text-muted-foreground">{secret.variable}</span>
              )}
              <span className={secret.set ? "text-run-succeeded" : "text-muted-foreground"}>
                {secret.set ? pluginCopy.secretSet : pluginCopy.secretUnset}
              </span>
              {secret.required && (
                <span className="text-xs text-muted-foreground">{pluginCopy.secretRequired}</span>
              )}
            </span>
            <span className="text-muted-foreground">{secret.description}</span>
          </li>
        ))}
      </ul>
    </DetailSection>
  );

/** What a plugin reaches beyond its own code: hosts, a webhook, and the instance's services. */
const Reach = ({ name, manifest }: Pick<ManifestProps, "name" | "manifest">) => (
  <DetailSection title={pluginCopy.reach}>
    <div className="flex flex-col gap-1">
      <p className="font-medium">{pluginCopy.egress}</p>
      {manifest.egress.length === 0 ? (
        <p className="text-muted-foreground">{pluginCopy.noEgress}</p>
      ) : (
        <ul className="flex flex-wrap gap-x-3 gap-y-1">
          {manifest.egress.map((host) => (
            <li key={host} className="font-mono text-xs">
              {host}
            </li>
          ))}
        </ul>
      )}
    </div>
    {(manifest.webhook || manifest.uses.length > 0 || manifest.factoryEvents.length > 0) && (
      <ul className="flex list-disc flex-col gap-1 pl-4">
        {manifest.webhook && <li>{pluginCopy.webhook(name)}</li>}
        {manifest.uses.map(({ service, sentence }) => (
          <li key={service}>{sentence.message}</li>
        ))}
        {manifest.factoryEvents.map(({ event, sentence }) => (
          <li key={event}>{sentence.message}</li>
        ))}
      </ul>
    )}
  </DetailSection>
);

const Streams = ({ manifest }: Pick<ManifestProps, "manifest">) =>
  manifest.streams.length > 0 && (
    <DetailSection title={pluginCopy.streams}>
      <ul className="flex flex-col gap-1">
        {manifest.streams.map((stream) => (
          <li key={stream.name} className="flex flex-wrap items-baseline gap-x-2">
            <span>{stream.label}</span>
            <span className="font-mono text-xs text-muted-foreground">{stream.name}</span>
          </li>
        ))}
      </ul>
    </DetailSection>
  );

/** The operations that a plugin declares, with the right each needs. */
const Operations = ({ manifest, agentOperations }: Omit<ManifestProps, "name">) =>
  manifest.operations.length > 0 && (
    <DetailSection title={pluginCopy.operations}>
      <p className="text-muted-foreground">{agentOperations.message}</p>
      <div className="@container -mx-2">
        <Table>
          <TableHeader>
            <TableRow variant="static">
              <TableHead>{pluginCopy.operation}</TableHead>
              <TableHead>{pluginCopy.right}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {manifest.operations.map((operation) => (
              <TableRow key={operation.name} variant="static">
                <TableCell>
                  <span className="flex flex-col gap-0.5">
                    <span>{operation.label}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {operation.name}
                    </span>
                  </span>
                </TableCell>
                <TableCell>
                  {pluginCopy.operationRight(operation.permission, operation.scope)}
                  {operation.confirm && (
                    <span className="ml-2 text-xs text-muted-foreground">{pluginCopy.confirm}</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </DetailSection>
  );

type PluginPageProps = {
  readonly plugin: PluginView;
  readonly view: PluginsView;
};

const PluginPage = ({ plugin, view }: PluginPageProps) => {
  const can = useInstanceCan();
  const [adding, setAdding] = useState(false);
  const entry = useQuery(pluginEntryQuery(plugin.name)).data;
  const key = entityKey("plugin", plugin.name);
  const { manifest } = plugin;
  // Only an entry that exists gets the editor's Edit, Delete, and history. Without one, Add entry
  // opens the text editor on a new entry, for the settings that the form doesn't render.
  const stored = entry !== undefined && entry.entity !== null;
  const missing = entry !== undefined && entry.entity === null;
  return (
    <ConfigurationPage
      title={plugin.name}
      {...(stored ? { entity: key } : {})}
      marks={<PluginStatus plugin={plugin} />}
      actions={
        missing &&
        can.createEntity.plugin.allowed && (
          <CommandButton
            command={pluginCopy.addEntryCommand(plugin.name)}
            variant="outline"
            disabled={adding}
            onClick={() => setAdding(true)}
          >
            {pluginCopy.addEntry}
          </CommandButton>
        )
      }
    >
      {adding && missing ? (
        <NewPluginEntry plugin={plugin.name} number={entry.number} close={() => setAdding(false)} />
      ) : (
        <>
          <PluginTrust trust={view.trust} />
          <DetailColumns facts={<PluginFacts plugin={plugin} />}>
            {plugin.reason !== null && (
              <Alert variant="destructive" role="status">
                <AlertTitle>
                  {plugin.load === "Refused" ? pluginCopy.refused : pluginCopy.failed}
                </AlertTitle>
                <AlertDescription className="wrap-anywhere">{plugin.reason}</AlertDescription>
              </Alert>
            )}
            {manifest === null ? (
              <p className="text-muted-foreground">{pluginCopy.noManifest}</p>
            ) : (
              <>
                <DetailSection title={pluginCopy.settings}>
                  <PluginSettings plugin={plugin.name} schema={manifest.settings} />
                </DetailSection>
                <Secrets manifest={manifest} />
                <Reach name={plugin.name} manifest={manifest} />
                <Streams manifest={manifest} />
                <Operations manifest={manifest} agentOperations={view.agentOperations} />
              </>
            )}
            <DetailSection title={pluginCopy.preflight} aside={pluginCopy.preflightTiming}>
              <PluginPreflight plugin={plugin} />
            </DetailSection>
          </DetailColumns>
        </>
      )}
    </ConfigurationPage>
  );
};

type PluginDetailProps = {
  readonly name: string;
  readonly view: PluginsView;
};

/**
 * Renders a plugin: how the server loaded it, its settings form, its secrets, what it reaches, its
 * streams and operations, and its preflight. Edit opens its entry in the text editor, and Add
 * entry opens a new one when the instance has none.
 */
export const PluginDetail = ({ name, view }: PluginDetailProps) => {
  const plugin = view.plugins.find((candidate) => candidate.name === name);
  if (plugin === undefined)
    return (
      <ConfigurationPage title={name}>
        <Missing title={pluginCopy.missingTitle}>
          {pluginCopy.missing(name)}{" "}
          <Link to="/configuration/plugins" className="text-primary hover:underline">
            {pluginCopy.allPlugins}
          </Link>
          .
        </Missing>
      </ConfigurationPage>
    );
  return <PluginPage plugin={plugin} view={view} />;
};

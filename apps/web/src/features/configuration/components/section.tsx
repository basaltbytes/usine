import { type ReactNode, useId, useState } from "react";
import { Page, PageHeading } from "~/components/page";
import { StatusBadge } from "~/components/status-badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { cn } from "~/lib/utils";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/core/configuration";
import { workerTargetsCopy } from "~/features/configuration/strings";
import { ConfigurationHeader } from "~/features/configuration/components/header";
import { EntityHistoryLink } from "~/features/configuration/components/editor/history/link";
import { EntityEditor } from "~/features/configuration/components/editor/entity";
import {
  CreationContext,
  CreationForm,
  NewEntityButton,
} from "~/features/configuration/components/editor/create";

type ConfigurationPageProps = {
  readonly title: string;
  readonly entity?: ConfigurationEntityKey;
  /** Shows the form of `entity` at once instead of behind Edit; see `EntityEditor`. */
  readonly direct?: boolean;
  /** Shown under the header of an `entity` page, above its form. */
  readonly notice?: ReactNode;
  readonly createKind?: ConfigurationEntityKind;
  /** Opens the creation form with this member's login preselected, for a role binding. */
  readonly initialMember?: string | undefined;
  /** The project of the page: a new role binding has it as scope, and a new loop is in it. */
  readonly project?: string | undefined;
  /** Whether the list is empty; its `ListEmpty` then holds the create button instead of the title row. */
  readonly empty?: boolean;
  readonly leading?: ReactNode;
  readonly counts?: string;
  readonly marks?: ReactNode;
  readonly file?: string;
  readonly actions?: ReactNode;
  /**
   * Keeps the header row in view while the page scrolls, for a page with unsaved changes in it.
   * The row has no visible title: the breadcrumb shows it.
   */
  readonly stickyHeader?: boolean;
  /** Opens the page at its last scroll position. By default, a page without an `entity` does. */
  readonly list?: boolean;
  readonly children?: ReactNode;
};

/** `file` is the export path shown on a detail page. */
export const ConfigurationPage = ({
  title,
  entity,
  direct = false,
  notice,
  createKind,
  initialMember,
  project,
  empty = false,
  leading,
  counts,
  marks,
  file,
  actions,
  stickyHeader = false,
  list,
  children,
}: ConfigurationPageProps) => {
  const heading = (
    <div className="flex min-w-0 flex-col gap-1">
      <PageHeading
        title={title}
        titleHidden={stickyHeader}
        leading={leading}
        counts={empty ? undefined : counts}
      >
        {marks}
      </PageHeading>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4">
        {file !== undefined && (
          <p className="font-mono text-xs text-muted-foreground wrap-anywhere">{file}</p>
        )}
        {entity !== undefined && <EntityHistoryLink entity={entity} />}
      </div>
    </div>
  );
  const [creating, setCreating] = useState(initialMember !== undefined);
  return (
    // With `initialMember`, the page opens at its form instead.
    <Page width="full" list={initialMember === undefined && (list ?? entity === undefined)}>
      <div data-slot="configuration" className="flex min-w-0 flex-col gap-6">
        {entity === undefined ? (
          <CreationContext.Provider
            value={
              createKind === undefined
                ? null
                : { kind: createKind, creating, start: () => setCreating(true) }
            }
          >
            <ConfigurationHeader
              heading={heading}
              sticky={stickyHeader}
              actions={
                createKind === undefined || empty ? (
                  actions
                ) : (
                  <>
                    {actions}
                    <NewEntityButton />
                  </>
                )
              }
            />
            {creating && createKind !== undefined && (
              <CreationForm
                kind={createKind}
                initialMember={initialMember}
                project={project}
                cancel={() => setCreating(false)}
              />
            )}
            {children}
          </CreationContext.Provider>
        ) : (
          <EntityEditor
            key={entity.key}
            entity={entity}
            heading={heading}
            actions={actions}
            direct={direct}
            notice={notice}
          >
            {children}
          </EntityEditor>
        )}
      </div>
    </Page>
  );
};

type DetailColumnsProps = {
  readonly facts: ReactNode;
  readonly children: ReactNode;
};

/** On narrow screens, renders the facts rail before the main column. */
export const DetailColumns = ({ facts, children }: DetailColumnsProps) => (
  <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_19rem]">
    <div className="flex min-w-0 flex-col gap-8 max-lg:order-2">{children}</div>
    <aside className="min-w-0 max-lg:order-1 lg:border-l lg:pl-6">{facts}</aside>
  </div>
);

type DetailSectionProps = {
  readonly title: string;
  /** A short note next to the title, for example a count. */
  readonly aside?: ReactNode;
  readonly children: ReactNode;
};

export const DetailSection = ({ title, aside, children }: DetailSectionProps) => {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={id} className="text-md font-semibold">
          {title}
        </h2>
        {aside !== undefined && <p className="text-xs text-muted-foreground">{aside}</p>}
      </header>
      {children}
    </section>
  );
};

type FactsProps = { readonly children: ReactNode };

export const Facts = ({ children }: FactsProps) => (
  <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-3 text-sm">{children}</dl>
);

type FactProps = {
  readonly label: string;
  readonly children: ReactNode;
};

export const Fact = ({ label, children }: FactProps) => (
  <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="min-w-0 wrap-anywhere">{children}</dd>
  </>
);

type UnsetProps = { readonly children: ReactNode };

export const Unset = ({ children }: UnsetProps) => (
  <span className="text-muted-foreground">{children}</span>
);

type WorkersFactProps = {
  /** The eligible workers, or null when nothing restricts them. */
  readonly workers: readonly string[] | null;
  /** The text shown when `workers` is null. */
  readonly any: string;
  readonly note?: string | undefined;
};

export const WorkersFact = ({ workers, any, note }: WorkersFactProps) => (
  <Fact label={workerTargetsCopy.label}>
    {workers === null ? (
      <Unset>{any}</Unset>
    ) : (
      <ul className="flex flex-col gap-0.5">
        {workers.map((worker) => (
          <li key={worker}>
            <code className="font-mono text-xs">{worker}</code>
          </li>
        ))}
      </ul>
    )}
    {note !== undefined && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
  </Fact>
);

type FrontmatterProps = {
  readonly entries: ReadonlyArray<readonly [string, string]>;
  readonly className?: string;
};

export const Frontmatter = ({ entries, className }: FrontmatterProps) => (
  <dl
    className={cn(
      "grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 py-1 font-mono text-xs ligatures-none",
      className,
    )}
  >
    {entries.map(([key, value]) => (
      <div key={key} className="contents">
        <dt className="text-muted-foreground">{key}:</dt>
        <dd className="whitespace-pre-wrap text-foreground wrap-anywhere">{value}</dd>
      </div>
    ))}
  </dl>
);

export const NotLoaded = () => <StatusBadge state="Failed" label="Not loaded" />;

type MissingProps = {
  readonly title: string;
  readonly children: ReactNode;
};

/** Renders a detail page for a name that the loaded configuration does not contain. */
export const Missing = ({ title, children }: MissingProps) => (
  <Empty variant="section" className="items-start text-left">
    <EmptyHeader className="items-start">
      <EmptyTitle variant="heading">{title}</EmptyTitle>
      <EmptyDescription variant="body">{children}</EmptyDescription>
    </EmptyHeader>
  </Empty>
);

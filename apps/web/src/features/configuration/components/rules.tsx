import { useState } from "react";
import type { ConfigurationView } from "@usine/api/configuration";
import { entityKey } from "~/features/configuration/lib/entities";
import { ruleCopy } from "~/lib/configuration/strings";
import {
  CreationContext,
  CreationForm,
  NewEntityButton,
} from "~/features/configuration/components/editor/create";
import { EntityEditor } from "~/features/configuration/components/editor/entity";
import { EntityHistoryLink } from "~/features/configuration/components/editor/history/link";
import { NotLoaded } from "~/features/configuration/components/section";

type SupervisorRulesProps = { readonly configuration: ConfigurationView };
export const SupervisorRules = ({ configuration }: SupervisorRulesProps) => {
  const [creating, setCreating] = useState(false);
  const close = () => setCreating(false);
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{ruleCopy.title}</h2>
        <CreationContext.Provider
          value={{ kind: "rule", creating, start: () => setCreating(true) }}
        >
          <NewEntityButton />
        </CreationContext.Provider>
      </div>
      <p>{ruleCopy.today(configuration.supervisorEventTurnsToday)}</p>
      <p className="text-muted-foreground">{ruleCopy.hint}</p>
      {creating && <CreationForm kind="rule" cancel={close} onSaved={close} />}
      {configuration.rules.map(({ name, scope, stream, paused, active, quarantine }) => {
        const entity = entityKey("rule", name);
        return (
          <EntityEditor
            key={name}
            entity={entity}
            heading={
              <div className="flex flex-col gap-1">
                <h3 className="font-medium">{name}</h3>
                <p>
                  {scope._tag === "Project" ? scope.project : ruleCopy.instance} · {stream} ·{" "}
                  {quarantine !== undefined ? (
                    <NotLoaded />
                  ) : paused ? (
                    ruleCopy.paused
                  ) : active ? (
                    ruleCopy.active
                  ) : (
                    ruleCopy.inactive
                  )}
                </p>
                <EntityHistoryLink entity={entity} />
              </div>
            }
          />
        );
      })}
    </section>
  );
};

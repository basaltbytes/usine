import { LoopFields } from "~/features/configuration/components/forms/loop/fields";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { ProjectFields } from "~/features/configuration/components/forms/project/fields";
import type { FormFieldsProps } from "~/features/configuration/lib/forms";
import { BindingFields } from "~/features/configuration/components/forms/binding/fields";
import { RuleFields } from "./rule";
import { AgentFields } from "./agent";
import { WorkerFields } from "./worker";
import { SettingsFields } from "./settings";
import { RepositoryFields } from "./repository";

type EntityFieldsProps = FormFieldsProps & { readonly entity: ConfigurationEntityKey };
export const EntityFields = ({ entity, ...fields }: EntityFieldsProps) => {
  switch (entity.kind) {
    case "rule":
      return <RuleFields {...fields} />;
    case "binding":
      return <BindingFields {...fields} />;
    case "loop":
      return <LoopFields {...fields} name={entity.identifier} />;
    case "agent":
      return <AgentFields {...fields} />;
    case "worker":
      return <WorkerFields {...fields} />;
    case "settings":
      return <SettingsFields {...fields} />;
    case "project":
      return <ProjectFields {...fields} />;
    case "repository":
      return <RepositoryFields {...fields} />;
    default:
      return null;
  }
};

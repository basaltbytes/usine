import { LoopFields } from "~/features/configuration/components/forms/loop/fields";
import type { ReactNode } from "react";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/core/configuration";
import { ProjectFields } from "~/features/configuration/components/forms/project/fields";
import type { FormFieldsProps } from "~/features/configuration/lib/forms";
import { BindingFields } from "~/features/configuration/components/forms/binding/fields";
import { RuleFields } from "./rule";
import { AgentFields } from "./agent";
import { WorkerFields } from "./worker";
import { SettingsFields } from "./settings";
import { RepositoryFields } from "./repository";

type RenderFields = (fields: FormFieldsProps, identifier: string) => ReactNode;

const renderers = {
  rule: (fields) => <RuleFields {...fields} />,
  binding: (fields) => <BindingFields {...fields} />,
  loop: (fields, name) => <LoopFields {...fields} name={name} />,
  agent: (fields) => <AgentFields {...fields} />,
  worker: (fields) => <WorkerFields {...fields} />,
  settings: (fields) => <SettingsFields {...fields} />,
  project: (fields) => <ProjectFields {...fields} />,
  repository: (fields) => <RepositoryFields {...fields} />,
  label: undefined,
  plugin: undefined,
} satisfies Record<ConfigurationEntityKind, RenderFields | undefined>;

export const hasEntityFields = (kind: ConfigurationEntityKind) => renderers[kind] !== undefined;

type EntityFieldsProps = FormFieldsProps & { readonly entity: ConfigurationEntityKey };
export const EntityFields = ({ entity, ...fields }: EntityFieldsProps) =>
  renderers[entity.kind]?.(fields, entity.identifier) ?? null;

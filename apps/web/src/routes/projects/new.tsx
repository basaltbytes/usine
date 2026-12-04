import { createFileRoute, useRouter } from "@tanstack/react-router";
import { CreationForm } from "~/features/configuration/components/editor/create";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { navigationCopy } from "~/lib/configuration/strings";

const NewProject = () => {
  const router = useRouter();
  return (
    <ConfigurationPage title={navigationCopy.newProject}>
      <CreationForm kind="project" titled={false} cancel={() => router.history.back()} />
    </ConfigurationPage>
  );
};

export const Route = createFileRoute("/projects/new")({ component: NewProject });

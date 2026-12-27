import { entityKey } from "~/features/configuration/lib/entities";
import { Link } from "@tanstack/react-router";
import type { ConfigurationView } from "@usine/api/configuration";
import { FileError } from "~/features/configuration/components/file-error";
import { LoadedLoop } from "~/features/configuration/components/loops/loaded";
import { type PauseLoop } from "~/features/configuration/components/loops/list";
import { PauseButton } from "~/features/configuration/components/loops/pause-button";
import { LoopState } from "~/features/configuration/components/loops/state";
import { ConfigurationPage, Missing, NotLoaded } from "~/features/configuration/components/section";

type LoopDetailProps = {
  /** The project whose Loops page leads to the loop. */
  readonly project: string;
  readonly name: string;
  readonly configuration: ConfigurationView;
  readonly pause: PauseLoop | null;
};

/** `name` is the Loop file name without `.md`. */
export const LoopDetail = ({ project, name, configuration, pause }: LoopDetailProps) => {
  const loop = configuration.loops.find((candidate) => candidate.name === name);
  if (loop !== undefined)
    return (
      <ConfigurationPage
        entity={entityKey("loop", name)}
        title={loop.name}
        marks={<LoopState paused={loop.paused} />}
        file={loop.file}
        actions={pause !== null && <PauseButton loop={loop} pause={pause} variant="outline" />}
      >
        <LoadedLoop loop={loop} configuration={configuration} pause={pause} />
      </ConfigurationPage>
    );
  const quarantined = configuration.quarantinedLoops.find((candidate) => candidate.name === name);
  if (quarantined !== undefined)
    return (
      <ConfigurationPage
        entity={entityKey("loop", name)}
        title={quarantined.name}
        marks={<NotLoaded />}
        file={quarantined.file}
      >
        <FileError error={quarantined.error} consequence="No runs until the file loads." />
      </ConfigurationPage>
    );
  return (
    <ConfigurationPage
      entity={entityKey("loop", name)}
      title={name}
      // A notice also shows above the draft of a loop that another member deleted.
      notice={
        <Missing title="Loop not found">
          The configuration has no file <code>loops/{name}.md</code>.{" "}
          <Link
            to="/projects/$project/loops"
            params={{ project }}
            className="text-primary hover:underline"
          >
            See the loops of the project
          </Link>
          .
        </Missing>
      }
    />
  );
};

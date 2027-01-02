import type { ConfigFileError, FileStage } from "@usine/core/configuration";
import { Option } from "effect";

const stageLabel = {
  read: "Could not read the file",
  yaml: "Frontmatter is not valid YAML",
  frontmatter: "Frontmatter block missing or not closed",
  schema: "Invalid file name or field value",
  expression: "Invalid expression",
  reference: "Unknown agent, repository, or tag",
  plugin: "Plugin not loaded",
} satisfies Record<FileStage, string>;

type FileErrorProps = {
  readonly error: ConfigFileError;
  /**
   * What the failure stops, followed by how to fix the file. Omit it to show the failure alone. An
   * error of an unloaded plugin never shows it: its file needs no fix.
   */
  readonly consequence?: string;
};

export const FileError = ({ error, consequence }: FileErrorProps) => {
  const expression = Option.getOrUndefined(error.expression);
  return (
    <div className="flex max-w-[72ch] flex-col gap-3">
      <div className="flex flex-col gap-1 rounded-lg border border-destructive/25 bg-destructive/8 px-3 pt-2 pb-2.5 wrap-anywhere">
        <p className="font-medium text-destructive">{stageLabel[error.stage]}</p>
        <p>{error.message}</p>
        {expression !== undefined && (
          <code className="mt-1 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
            {expression}
          </code>
        )}
      </div>
      {consequence !== undefined && error.stage !== "plugin" && (
        <p className="text-muted-foreground">
          {consequence} Fix <code className="font-mono text-xs">{error.file}</code>, then reload the
          configuration.
        </p>
      )}
    </div>
  );
};

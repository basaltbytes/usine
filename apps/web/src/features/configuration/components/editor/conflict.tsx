import { Schema } from "effect";
import { useQuery } from "@tanstack/react-query";
import type {
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/core/configuration";
import { OperatorHttpError } from "@usine/api/operator";
import { CodeBlock } from "~/components/ai-elements/code-block";
import { Button } from "~/components/ui/button";
import { ErrorAlert } from "~/components/error-alert";
import { entityQuery } from "~/features/configuration/queries";
import { configurationDiff } from "~/features/configuration/lib/diff";
import { editorCopy } from "~/features/configuration/strings";

type ConflictProps = {
  readonly entity: ConfigurationEntityKey;
  readonly before: string;
  readonly number: ConfigurationRevisionNumber;
  readonly reload: (current: {
    readonly text: string;
    readonly number: ConfigurationRevisionNumber;
    /** The stored value; null once the entity is deleted. */
    readonly value: Schema.Json | null;
  }) => void;
  /** What the conflict means and what reloading keeps, when it isn't the text editor's draft. */
  readonly message?: string;
  readonly reloadLabel?: string;
  /** Whether Reload is unavailable for now, such as while a save runs. */
  readonly disabled?: boolean;
};

export const Conflict = ({
  entity,
  before,
  number,
  reload,
  message = editorCopy.conflict,
  reloadLabel = editorCopy.reload,
  disabled = false,
}: ConflictProps) => {
  const current = useQuery({ ...entityQuery(entity), staleTime: 0, refetchOnMount: "always" });
  const deleted =
    Schema.is(OperatorHttpError)(current.error) && current.error.error === "ConfigurationNotFound";
  // After a 404 the query still holds the entity that it read before.
  const text = deleted ? "" : current.data?.text;
  const value = deleted ? null : (current.data?.value ?? null);
  const loadedNumber = deleted ? number : current.data?.number;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={message}>
      <p role="alert" className="text-warning">
        {message}
      </p>
      {current.isPending && <p role="status">{editorCopy.loading}</p>}
      {current.isError && !deleted && <ErrorAlert message={current.error.message} />}
      {text !== undefined && loadedNumber !== undefined && !current.isFetching && (
        <>
          <p>{editorCopy.revision(loadedNumber)}</p>
          {deleted && <p>{editorCopy.deletedConflict}</p>}
          <CodeBlock
            code={configurationDiff(entity.key, before, text) || editorCopy.noDiff}
            language="diff"
          />
          <div>
            <Button
              variant="outline"
              disabled={disabled}
              onClick={() => {
                reload({ text, number: loadedNumber, value });
              }}
            >
              {reloadLabel}
            </Button>
          </div>
        </>
      )}
    </section>
  );
};

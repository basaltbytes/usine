import { isApiError } from "@usine/api/errors";
import { ErrorAlert } from "~/components/error-alert";
import { rejectionMessage } from "~/lib/api";

type WriteFailureProps = { readonly error: Error };

export const WriteFailure = ({ error }: WriteFailureProps) => (
  <div role="alert" className="min-w-0 space-y-2 wrap-anywhere">
    <ErrorAlert message={rejectionMessage(error)} />
    {isApiError(error, "configuration.invalid") && (
      <ul className="space-y-1 text-destructive">
        {error.data.problems.map((problem, index) => (
          <li key={index}>
            <code>
              {problem.entity.key}
              {problem.path.length > 0 ? `.${problem.path.join(".")}` : ""}
            </code>
            : {problem.message}
          </li>
        ))}
      </ul>
    )}
    {isApiError(error, "configuration.restart_required") && (
      <ul className="space-y-1 text-destructive">
        {error.data.fields.map((field) => (
          <li key={field}>
            <code>{field}</code>
          </li>
        ))}
      </ul>
    )}
    {isApiError(error, "configuration.revert_blocked") && (
      <ul className="text-destructive">
        {error.data.entities.map((key) => (
          <li key={key.key}>{key.key}</li>
        ))}
      </ul>
    )}
  </div>
);

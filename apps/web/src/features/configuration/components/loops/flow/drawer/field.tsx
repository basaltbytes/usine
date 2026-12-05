import { useId, type ReactNode } from "react";
import { cn } from "~/lib/utils";

type FieldProps = {
  readonly label: string;
  /** Text under the control. An empty hint keeps its line, so a hint that changes moves nothing. */
  readonly hint?: ReactNode;
  /** The server's problems with the field, under it. */
  readonly problems?: ReadonlyArray<string>;
  /** The control, or the value without a control; `id` names it for the label. */
  readonly children: (id: string) => ReactNode;
  readonly className?: string;
};

/** A field of the loop drawer: a label, the control, a hint, and the server's problems. */
export const Field = ({ label, hint, problems = [], children, className }: FieldProps) => {
  const id = useId();
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      {children(id)}
      {hint !== undefined && <p className="min-h-4 text-xs text-muted-foreground">{hint}</p>}
      <Problems messages={problems} />
    </div>
  );
};

type ProblemsProps = { readonly messages: ReadonlyArray<string> };

/** The server's problems with one field, each as an alert. */
export const Problems = ({ messages }: ProblemsProps) =>
  messages.map((message) => (
    <p
      key={message}
      role="alert"
      className="text-xs whitespace-pre-wrap text-destructive wrap-anywhere"
    >
      {message}
    </p>
  ));

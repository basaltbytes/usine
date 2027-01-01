import type { ComponentProps } from "react";
import { Input } from "~/components/ui/input";

/** A value to offer, and its name when that differs. */
export type Suggestion = { readonly id: string; readonly label?: string };

type SuggestedInputProps = Omit<ComponentProps<typeof Input>, "id" | "list" | "type"> & {
  readonly id: string;
  readonly suggestions: ReadonlyArray<Suggestion>;
};

/** A text input that lists `suggestions` and accepts any other text. */
export const SuggestedInput = ({ id, suggestions, ...props }: SuggestedInputProps) => (
  <>
    <Input {...props} id={id} type="text" list={`${id}-options`} />
    <datalist id={`${id}-options`}>
      {suggestions.map((suggestion) => (
        <option key={suggestion.id} value={suggestion.id} label={suggestion.label} />
      ))}
    </datalist>
  </>
);

import type { ComponentProps } from "react";
import { Input } from "~/components/ui/input";

type SuggestedInputProps = Omit<ComponentProps<typeof Input>, "id" | "list" | "type"> & {
  readonly id: string;
  readonly suggestions: ReadonlyArray<string>;
};

/** A text input that lists `suggestions` and accepts any other text. */
export const SuggestedInput = ({ id, suggestions, ...props }: SuggestedInputProps) => (
  <>
    <Input {...props} id={id} type="text" list={`${id}-options`} />
    <datalist id={`${id}-options`}>
      {suggestions.map((suggestion) => (
        <option key={suggestion} value={suggestion} />
      ))}
    </datalist>
  </>
);

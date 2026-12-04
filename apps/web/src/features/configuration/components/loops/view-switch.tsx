import { useNavigate } from "@tanstack/react-router";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { flowCopy } from "~/features/configuration/strings";

type LoopsView = "list" | "flow";

type LoopsViewSwitchProps = { readonly view: LoopsView };

/** Switches the Loops page between the list of loops and the Flow view of their label changes. */
export const LoopsViewSwitch = ({ view }: LoopsViewSwitchProps) => {
  const navigate = useNavigate();
  return (
    <ToggleGroup
      aria-label={flowCopy.views.label}
      variant="outline"
      size="sm"
      spacing={0}
      value={[view]}
      onValueChange={([selected]) => {
        if (selected === "flow")
          void navigate({ to: "/configuration/loops", search: { view: "flow" } });
        else if (selected === "list") void navigate({ to: "/configuration/loops", search: {} });
      }}
    >
      <ToggleGroupItem value="list">{flowCopy.views.list}</ToggleGroupItem>
      <ToggleGroupItem value="flow">{flowCopy.views.flow}</ToggleGroupItem>
    </ToggleGroup>
  );
};

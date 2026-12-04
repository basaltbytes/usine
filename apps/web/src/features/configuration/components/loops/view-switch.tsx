import { useNavigate } from "@tanstack/react-router";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { flowCopy } from "~/features/configuration/strings";

type LoopsView = "list" | "flow";

type LoopsViewSwitchProps = { readonly project: string; readonly view: LoopsView };

/** Switches the Loops page between the list of loops and the Flow view of their label changes. */
export const LoopsViewSwitch = ({ project, view }: LoopsViewSwitchProps) => {
  const navigate = useNavigate();
  return (
    <ToggleGroup
      aria-label={flowCopy.views.label}
      variant="outline"
      size="sm"
      spacing={0}
      value={[view]}
      onValueChange={([selected]) => {
        if (selected !== "flow" && selected !== "list") return;
        void navigate({
          to: "/projects/$project/loops",
          params: { project },
          search: selected === "list" ? { view: selected } : {},
        });
      }}
    >
      <ToggleGroupItem value="flow">{flowCopy.views.flow}</ToggleGroupItem>
      <ToggleGroupItem value="list">{flowCopy.views.list}</ToggleGroupItem>
    </ToggleGroup>
  );
};

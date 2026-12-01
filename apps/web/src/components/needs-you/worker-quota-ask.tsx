import type { ReactNode } from "react";
import { useState } from "react";
import type { WorkerQuotaNeed } from "@usine/orchestrator/operator";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { needCopy, needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";
import { OpenWorker } from "./open-worker";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type WorkerQuotaAskProps = {
  readonly need: WorkerQuotaNeed;
  readonly dismiss?: ReactNode;
};

export const WorkerQuotaAsk = ({ need, dismiss }: WorkerQuotaAskProps) => {
  const harnessLabel = useHarnessLabel();
  const [showDetails, setShowDetails] = useState(false);
  const copy = needCopy(need, harnessLabel);
  return (
    <>
      <NeedItem
        copy={copy}
        heading={`${need.worker} · ${need.message}`}
        dismiss={dismiss}
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
        }
        actions={<OpenWorker worker={need.worker} />}
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.detail}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
};

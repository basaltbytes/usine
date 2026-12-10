import type { ReactNode } from "react";
import { useState } from "react";
import type { WorkerQuotaNeed } from "@usine/api/needs";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";
import { OpenWorker } from "./open-worker";

type WorkerQuotaAskProps = {
  readonly need: WorkerQuotaNeed;
  readonly dismiss?: ReactNode;
};

export const WorkerQuotaAsk = ({ need, dismiss }: WorkerQuotaAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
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
            <DialogTitle>{notice.title}</DialogTitle>
            <DialogDescription>{notice.message}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
};

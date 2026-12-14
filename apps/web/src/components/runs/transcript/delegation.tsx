import { TranscriptToolRow } from "~/components/runs/transcript/tool/tool";
import { Gutter } from "~/components/runs/transcript/gutter";
import { ReaderLine } from "~/components/runs/transcript/reader-line";
import type { DelegationRow } from "~/lib/runs/transcript/document/model";

type DelegationProps = {
  readonly row: DelegationRow;
  readonly speaker: string | null;
};

export const Delegation = ({ row, speaker }: DelegationProps) => (
  <ReaderLine gutter={<Gutter receivedAt={row.tool.receivedAt} speaker={speaker} />}>
    <TranscriptToolRow entry={row.tool} />
  </ReaderLine>
);

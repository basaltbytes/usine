import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { UpgradeTiming } from "@usine/core/upgrade";
import { UpgradeRequest } from "@usine/api/upgrade";
import { refusal } from "@usine/core/can";
import { Option } from "effect";
import { CommandButton } from "~/components/command-palette/button";
import { upgradeQuery, useUpgradeCheck } from "~/features/configuration/queries";
import {
  upgradeCancel,
  upgradeCheck,
  upgradeCopy,
  upgradeAvailable,
  upgradesTitle,
  upgradeNow,
  upgradeAfterAttempts,
  upgradeChanges,
  upgradeUnsupported,
  upgradeGuide,
  upgradeCurrent,
  upgradeOff,
  upgradeStale,
  upgradeRolledBack,
  upgradeFailed,
} from "~/features/configuration/strings";
import { api, rejectionMessage } from "~/lib/api";
import { useInstanceCan } from "~/lib/permissions";

const releaseRef = (version: string) =>
  /-next\.\d+\.g([0-9a-f]{7,40})$/u.exec(version)?.[1] ?? `@usine/server@${version}`;

export const Upgrades = () => {
  // After a failed read, `data` is the status of an earlier one.
  const { data, isError: stale, error: readError } = useSuspenseQuery(upgradeQuery());
  const queries = useQueryClient();
  const request = useMutation({
    mutationFn: (payload: UpgradeRequest) => api((client) => client.requestUpgrade({ payload })),
    onSuccess: () => queries.invalidateQueries(upgradeQuery()),
  });
  // Names the release that the page shows: the server can already offer another one.
  const install = (timing: UpgradeTiming) =>
    request.mutate(UpgradeRequest.make({ timing, version: Option.fromNullOr(data.available) }));
  const cancel = useMutation({
    mutationFn: () => api((client) => client.cancelUpgrade()),
    onSuccess: () => queries.invalidateQueries(),
  });
  const check = useUpgradeCheck();
  const checkRefusal = refusal(useInstanceCan().checkUpgrade);
  // A check can find a newer release than the one that the page shows.
  const installDisabled = request.isPending || check.isPending || stale;
  const busy = data.phase === "waiting" || data.phase === "installing";
  const compare =
    data.available === null
      ? null
      : `https://github.com/basaltbytes/usine/compare/${encodeURIComponent(releaseRef(data.running))}...${encodeURIComponent(releaseRef(data.available))}`;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="upgrades-title">
      <header className="flex items-center justify-between gap-3">
        <h2 id="upgrades-title" className="text-md font-semibold">
          {upgradesTitle}
        </h2>
        {data.supported && (
          <CommandButton
            command={upgradeCheck.command}
            aria-label={upgradeCheck.command}
            variant="ghost"
            size="sm"
            disabled={check.isPending || checkRefusal !== undefined}
            aria-describedby={checkRefusal === undefined ? undefined : "upgrades-check-reason"}
            onClick={check.send}
          >
            <ArrowsClockwiseIcon aria-hidden="true" />
            {upgradeCheck.label}
          </CommandButton>
        )}
      </header>
      {data.supported && checkRefusal !== undefined && (
        <p id="upgrades-check-reason" className="text-xs text-muted-foreground">
          {checkRefusal}
        </p>
      )}
      <dl className="grid gap-x-6 gap-y-2 border-y py-3 sm:grid-cols-[16rem_minmax(0,1fr)]">
        <dt className="text-muted-foreground">{upgradeCopy.running}</dt>
        <dd className="font-mono text-xs">{data.running}</dd>
        <dt className="text-muted-foreground">{upgradeCopy.channel}</dt>
        <dd>{upgradeCopy.names[data.channel]}</dd>
        <dt className="text-muted-foreground">{upgradeCopy.mode}</dt>
        <dd>{data.mode}</dd>
      </dl>
      {!data.supported ? (
        <p className="text-muted-foreground">
          {upgradeUnsupported}{" "}
          <a
            href={upgradeGuide.url}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline underline-offset-4"
          >
            {upgradeGuide.label}
          </a>
        </p>
      ) : (
        <>
          {(busy || !stale) && (
            <p role="status">
              {busy
                ? data.message
                : data.mode === "off"
                  ? upgradeOff
                  : data.available === null
                    ? upgradeCurrent
                    : upgradeAvailable(data.available)}
            </p>
          )}
          {data.phase === "waiting" && (
            <CommandButton
              command={upgradeCancel}
              variant="outline"
              className="self-start"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              {upgradeCancel}
            </CommandButton>
          )}
          {compare !== null && (
            <a
              href={compare}
              target="_blank"
              rel="noreferrer"
              className="w-fit text-primary underline underline-offset-4"
            >
              {upgradeChanges}
            </a>
          )}
          {data.available !== null && !busy && (
            <div className="flex flex-col items-start gap-3">
              {data.effect !== null && <p>{data.effect.now}</p>}
              <div className="flex flex-wrap gap-2">
                <CommandButton
                  command={upgradeNow}
                  disabled={installDisabled}
                  aria-describedby={stale ? "upgrades-stale" : undefined}
                  onClick={() => install("now")}
                >
                  {upgradeNow}
                </CommandButton>
                <CommandButton
                  command={upgradeAfterAttempts}
                  variant="outline"
                  disabled={installDisabled}
                  aria-describedby={stale ? "upgrades-stale" : undefined}
                  onClick={() => install("idle")}
                >
                  {upgradeAfterAttempts}
                </CommandButton>
              </div>
              {data.effect !== null && (
                <p className="text-xs text-muted-foreground">{data.effect.idle}</p>
              )}
            </div>
          )}
        </>
      )}
      {data.outcome?.status === "rolled-back" && (
        <p role="alert" className="text-destructive">
          {upgradeRolledBack(data.outcome.previous, data.outcome.target, data.outcome.reason)}
        </p>
      )}
      {data.outcome?.status === "failed" && (
        <p role="alert" className="text-destructive">
          {upgradeFailed(data.outcome.target, data.outcome.reason)}
        </p>
      )}
      {data.phase === "failed" && data.message !== null && (
        <p role="alert" className="text-destructive">
          {upgradeFailed(null, data.message)}
        </p>
      )}
      {stale && (
        <p id="upgrades-stale" role="alert" className="text-destructive">
          {upgradeStale(rejectionMessage(readError))}
        </p>
      )}
      {check.error !== null && (
        <p role="alert" className="text-destructive">
          {rejectionMessage(check.error)}
        </p>
      )}
      {cancel.isError && (
        <p role="alert" className="text-destructive">
          {rejectionMessage(cancel.error)}
        </p>
      )}
      {request.isError && (
        <p role="alert" className="text-destructive">
          {rejectionMessage(request.error)}
        </p>
      )}
    </section>
  );
};

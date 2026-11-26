"use client";

import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { fetcher } from "@/lib/swr-fetcher";
import { cn, formatINR } from "@/lib/utils";
import type { alertDetail } from "@/lib/bank-alerts/page-data";
import { StatusChip } from "./status-chip";

export type AlertDetail = NonNullable<Awaited<ReturnType<typeof alertDetail>>>;

function when(iso: string) {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** One alert in full: what the bank said, the email, Telegram, and what became of it. */
export function AlertDetailSheet({
  alertId,
  onOpenChange,
  onRecord,
  onAlready,
  onSkip,
  onResend,
  onMoveBack,
  onOpenRecord,
}: {
  alertId: string | null;
  onOpenChange: (open: boolean) => void;
  onRecord: (id: string) => void;
  onAlready: (d: AlertDetail) => void;
  onSkip: (id: string) => void;
  onResend: (id: string) => void;
  onMoveBack: (id: string) => void;
  onOpenRecord: (transactionId: string) => void;
}) {
  const { data: d, error } = useSWR<AlertDetail>(alertId ? `/api/bank-alerts/${alertId}` : null, fetcher);
  const open = d?.status === "PENDING" || d?.status === "DUPLICATE" || d?.status === "UNPARSED";
  const movable = !!d && (d.status === "SKIPPED" || d.status === "ALREADY_RECORDED" || d.status === "IGNORED" || d.deleted);

  return (
    <Sheet open={!!alertId} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Alert details</SheetTitle>
        </SheetHeader>
        {error && <p className="p-4 text-sm text-destructive">Couldn&apos;t load this alert.</p>}
        {!d && !error && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {d && (
          <div className="space-y-5 p-4">
            <div className="space-y-1.5">
              <StatusChip status={d.status} deleted={d.deleted} />
              <div
                className={cn(
                  "text-3xl font-semibold tabular-nums tracking-tight",
                  d.direction === "CREDIT" && "text-emerald-600 dark:text-emerald-400",
                )}
              >
                {d.amount == null ? "—" : `${d.direction === "CREDIT" ? "+" : "−"}${formatINR(d.amount)}`}
              </div>
              <div className="font-medium">{d.title}</div>
              <div className="text-sm text-muted-foreground">
                {when(d.receivedAt)}
                {d.channel ? ` · ${d.channel}` : ""}
              </div>
            </div>

            <Section title="What the bank said">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted-foreground">From</dt>
                <dd>{d.sourceLabel}</dd>
                <dt className="text-muted-foreground">Account</dt>
                <dd>{d.target ?? <span className="text-amber-700 dark:text-amber-400">Not matched yet — pick it when recording</span>}</dd>
                {d.counterparty && (
                  <>
                    <dt className="text-muted-foreground">{d.direction === "CREDIT" ? "From (payer)" : "Paid to"}</dt>
                    <dd className="break-all">{d.counterparty}</dd>
                  </>
                )}
                {d.reference && (
                  <>
                    <dt className="text-muted-foreground">Reference</dt>
                    <dd className="font-mono text-xs">{d.reference}</dd>
                  </>
                )}
              </dl>
            </Section>

            {(d.linked || d.skipReason || d.note) && (
              <Section title="What became of it">
                <div className="space-y-1 rounded-xl border bg-muted/30 p-3 text-sm">
                  {d.linked && (
                    <p>
                      Linked to <b>“{d.linked.description}”</b> · {d.linked.what}
                    </p>
                  )}
                  {d.skipReason && <p>Skipped · {d.skipReason}</p>}
                  {d.note && !d.linked && <p className="text-muted-foreground">{d.note}</p>}
                  {d.deleted && <p className="text-muted-foreground">The transaction was deleted in the app after it was recorded.</p>}
                </div>
              </Section>
            )}

            <Section title="The email">
              <div className="text-sm">
                <div className="font-medium">{d.subject}</div>
                <div className="text-muted-foreground break-all">{d.sender}</div>
              </div>
              {d.excerpt ? (
                <blockquote className="rounded-xl border bg-muted/30 p-3 text-sm leading-relaxed">{d.excerpt}</blockquote>
              ) : (
                <p className="text-xs text-muted-foreground">Only money alerts keep the email&apos;s text.</p>
              )}
            </Section>

            <Section title="Telegram">
              <div className="flex items-center justify-between gap-3 rounded-xl border p-3 text-sm">
                <span>
                  {!d.telegramLinked
                    ? "Telegram isn't connected."
                    : d.telegramSent
                      ? "Sent to Telegram."
                      : "Not sent to Telegram."}
                </span>
                {open && d.status !== "UNPARSED" && d.telegramLinked && (
                  <Button size="sm" variant="outline" onClick={() => onResend(d.id)}>
                    Resend
                  </Button>
                )}
              </div>
            </Section>

            <Section title="History">
              <ol className="space-y-2 text-sm">
                <li className="flex gap-2">
                  <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                  Received from the Mac agent · {when(d.receivedAt)}
                </li>
                {d.resolvedAt && (
                  <li className="flex gap-2">
                    <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                    Decided · {when(d.resolvedAt)}
                  </li>
                )}
                {open && (
                  <li className="flex gap-2 text-muted-foreground">
                    <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full border-2 border-muted-foreground/40" />
                    Waiting for you to record, link or skip it
                  </li>
                )}
              </ol>
            </Section>
          </div>
        )}
        {d && (
          <SheetFooter>
            <div className="flex w-full flex-wrap gap-2">
              {open && d.status !== "UNPARSED" && (
                <Button className="w-full" onClick={() => onRecord(d.id)}>
                  Record…
                </Button>
              )}
              {open && (
                <>
                  <Button variant="outline" className="flex-1" onClick={() => onAlready(d)}>
                    Already recorded…
                  </Button>
                  <Button variant="outline" className="flex-1" onClick={() => onSkip(d.id)}>
                    Skip…
                  </Button>
                </>
              )}
              {d.linked && (
                <Button variant="outline" className="flex-1" onClick={() => onOpenRecord(d.linked!.id)}>
                  Open the record
                </Button>
              )}
              {movable && (
                <Button variant="outline" className="flex-1" onClick={() => onMoveBack(d.id)}>
                  {d.status === "IGNORED" ? "It's a transaction" : "Move back to Needs action"}
                </Button>
              )}
            </div>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}

"use client";

import { useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Download, FileText, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmPopover } from "@/components/ui/confirm-popover";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatINR, formatDate } from "@/lib/utils";
import { fetcher } from "@/lib/swr-fetcher";
import {
  requestWithLockOverride,
  useLockOverride,
} from "@/contexts/lock-override";

/**
 * Read-only detail view for a single transaction. Opened by the View
 * (eye) icon on the transactions list. Renders every linked context
 * (category, account / card, beneficiary, vehicle, event, fuel,
 * medical record, transfer legs) plus inline previews of attached
 * receipts.
 *
 *   - Images render as `<img>` (lazy-loaded, click to enlarge).
 *   - PDFs render as an `<iframe>` embedded preview at a fixed height
 *     with a Download button. Avoids the new-tab roundtrip.
 *   - Each attachment row has its own Download button.
 *
 * The presigned URLs in the response are server-signed with a 5-min
 * TTL — so opening the dialog forces a fresh fetch (no stale URLs).
 */

type DetailResponse = {
  transaction: {
    id: string;
    type: "INCOME" | "EXPENSE" | "INVESTMENT" | "HAND_LOAN" | "TRANSFER";
    kind: string | null;
    amount: number;
    description: string;
    date: string;
    createdAt: string;
    updatedAt: string;
    editedAt: string | null;
    editNote: string | null;
    category: {
      id: string;
      name: string;
      parent: { id: string; name: string } | null;
    } | null;
    account: { id: string; name: string; kind: string } | null;
    card: { id: string; name: string } | null;
    beneficiary: { id: string; name: string } | null;
    paidByContact: { id: string; name: string } | null;
    paidByContactId: string | null;
    subscription: { id: string; name: string } | null;
    utilityProvider: { id: string; providerName: string; kind: string } | null;
    utilityBill: {
      id: string;
      provider: { id: string; providerName: string; kind: string };
    } | null;
    memberChargeType: "NONE" | "RECOVERABLE" | "GIFT";
    splits: Array<{
      id: string;
      contact: { id: string; name: string };
      amount: number;
      sharePercent: number | null;
      isRecoverable: boolean;
      notes: string | null;
      charge: {
        id: string;
        status: string;
        amount: number;
        settledAmount: number;
      } | null;
    }>;
    vehicle: { id: string; name: string; registrationNo: string | null } | null;
    event: { id: string; name: string; kind: string } | null;
    medicalRecord: {
      id: string;
      kind: "CHECKUP" | "HOSPITALIZATION";
      purpose: string;
      hospital: { id: string; name: string };
      patientContact: { id: string; name: string };
    } | null;
    hospitalizationStage: "PRE" | "DURING" | "POST" | null;
    transferId: string | null;
    transfer: {
      createsObligation: boolean;
      fromAccount: { id: string; name: string; kind: string } | null;
      toAccount: { id: string; name: string; kind: string } | null;
      fromContact: { id: string; name: string } | null;
      toContact: { id: string; name: string } | null;
    } | null;
    fuelQuantity: number | null;
    fuelUnit: string | null;
    fuelOdometer: number | null;
    author: { id: string; name: string } | null;
  };
  attachments: {
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    uploadedAt: string;
    uploadedBy: { id: string; name: string } | null;
    url: string | null;
  }[];
};


export function TransactionDetailDialog({
  transactionId,
  open,
  onOpenChange,
  onEdit,
  onDeleted,
}: {
  transactionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called when the user clicks the Edit button. The parent owns the
   * edit-dialog state so the two dialogs can hand off cleanly. */
  onEdit?: () => void;
  /** Called after a successful DELETE so the parent can refresh its
   * surrounding list / detail view. */
  onDeleted?: () => void;
}) {
  const confirmOverride = useLockOverride();
  const [deleting, setDeleting] = useState(false);
  const { data, isLoading } = useSWR<DetailResponse>(
    open && transactionId ? `/api/transactions/${transactionId}` : null,
    fetcher,
  );

  const tx = data?.transaction;
  const attachments = data?.attachments ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(48rem,calc(100%-2rem))] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Transaction details</DialogTitle>
        </DialogHeader>

        {isLoading && (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        )}

        {!isLoading && !tx && (
          <p className="py-12 text-center text-sm text-muted-foreground">
            Transaction not found.
          </p>
        )}

        {tx && (
          <div className="space-y-5">
            {/* Hero: amount + description */}
            <div className="rounded-xl border bg-card p-4">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {tx.type}
                    {tx.kind ? ` · ${tx.kind.replace(/_/g, " ")}` : ""}
                  </div>
                  <div
                    className={`mt-1 text-3xl font-semibold tabular-nums ${
                      tx.type === "INCOME"
                        ? "text-emerald-700 dark:text-emerald-400"
                        : tx.type === "EXPENSE"
                          ? ""
                          : ""
                    }`}
                  >
                    {tx.type === "INCOME" ? "+" : ""}
                    {formatINR(tx.amount)}
                  </div>
                </div>
                <div className="text-right text-xs text-muted-foreground">
                  {formatDate(tx.date)}
                </div>
              </div>
              <p className="mt-3 text-sm">{tx.description}</p>
            </div>

            {/* Metadata grid */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {tx.category && (
                <Field
                  label="Category"
                  value={
                    tx.category.parent
                      ? `${tx.category.parent.name} › ${tx.category.name}`
                      : tx.category.name
                  }
                />
              )}
              {tx.account && (
                <Field
                  label={
                    tx.type === "INCOME" ? "To account" : "Paid from"
                  }
                  value={`${tx.account.name} (${tx.account.kind.toLowerCase()})`}
                />
              )}
              {tx.card && <Field label="Card" value={tx.card.name} />}
              {tx.paidByContact && (
                <Field
                  label={
                    tx.memberChargeType === "RECOVERABLE"
                      ? "Paid by (you owe back)"
                      : tx.memberChargeType === "GIFT"
                        ? "Paid by (gift)"
                        : "Paid by"
                  }
                  value={tx.paidByContact.name}
                />
              )}
              {tx.beneficiary && tx.splits.length === 0 && (
                <Field
                  label={
                    tx.memberChargeType === "RECOVERABLE"
                      ? "For (recoverable)"
                      : tx.memberChargeType === "GIFT"
                        ? "For (gift)"
                        : "Beneficiary"
                  }
                  value={tx.beneficiary.name}
                />
              )}
              {tx.transfer?.createsObligation && tx.transfer.fromContact && (
                <Field
                  label="Obligation created"
                  value={`You owe ${tx.transfer.fromContact.name} — settle from their contact page`}
                  href={`/contacts/${tx.transfer.fromContact.id}`}
                />
              )}
              {tx.subscription && (
                <Field
                  label="Subscription"
                  value={tx.subscription.name}
                  href={`/subscriptions/${tx.subscription.id}`}
                />
              )}
              {tx.utilityBill && (
                <Field
                  label={`${tx.utilityBill.provider.providerName} bill`}
                  value={`${tx.utilityBill.provider.kind
                    .replace(/_/g, " ")
                    .toLowerCase()} · paid`}
                  href={`/bills/providers/${tx.utilityBill.provider.id}`}
                />
              )}
              {tx.utilityProvider && !tx.utilityBill && (
                // Provider-linked spend with no bill: either an advance
                // deposit (UTILITY_ADVANCE) or a prepaid recharge
                // (UTILITY_BILL) — label by kind so they don't look alike.
                <Field
                  label={
                    tx.kind === "UTILITY_ADVANCE"
                      ? `Advance to ${tx.utilityProvider.providerName}`
                      : `${tx.utilityProvider.providerName} recharge`
                  }
                  value={tx.utilityProvider.kind
                    .replace(/_/g, " ")
                    .toLowerCase()}
                  href={`/bills/providers/${tx.utilityProvider.id}`}
                />
              )}
              {tx.vehicle && (
                <Field
                  label="Vehicle"
                  value={`${tx.vehicle.name}${tx.vehicle.registrationNo ? ` · ${tx.vehicle.registrationNo}` : ""}`}
                />
              )}
              {tx.event && (
                <Field
                  label="Event / Trip"
                  value={`${tx.event.name} (${tx.event.kind.toLowerCase()})`}
                />
              )}
              {tx.medicalRecord && (
                <Field
                  label={`Medical · ${
                    tx.medicalRecord.kind === "CHECKUP"
                      ? "checkup"
                      : (tx.hospitalizationStage ?? "DURING").toLowerCase()
                  }`}
                  value={`${tx.medicalRecord.patientContact.name} · ${tx.medicalRecord.purpose} @ ${tx.medicalRecord.hospital.name}`}
                />
              )}
              {tx.fuelQuantity != null && (
                <Field
                  label="Fuel"
                  value={`${tx.fuelQuantity.toFixed(2)} ${tx.fuelUnit ?? "L"}${
                    tx.fuelOdometer != null
                      ? ` · ${tx.fuelOdometer.toLocaleString()} km`
                      : ""
                  }`}
                />
              )}
              {tx.author && <Field label="Logged by" value={tx.author.name} />}
            </div>

            {/* Splits — listed when the expense is shared with one or more
                contacts. Single split renders as a 1-row list with the
                same layout as multi-contact splits. */}
            {tx.splits.length > 0 && (
              <div className="rounded-lg border bg-muted/30 p-3 text-sm space-y-2">
                <div className="font-medium">
                  {tx.splits.length === 1
                    ? "Split with 1 contact"
                    : `Split between ${tx.splits.length} contacts`}
                </div>
                <div className="divide-y divide-border/60">
                  {tx.splits.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-3 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-sm truncate">{s.contact.name}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {s.isRecoverable
                            ? s.charge
                              ? `${formatINR(s.charge.settledAmount)} settled of ${formatINR(s.charge.amount)} · ${s.charge.status.replace(/_/g, " ").toLowerCase()}`
                              : "recoverable"
                            : "tag only"}
                        </div>
                      </div>
                      <div className="text-sm font-medium tabular-nums">
                        {formatINR(s.amount)}
                      </div>
                    </div>
                  ))}
                </div>
                {(() => {
                  const sumSplits = tx.splits.reduce((a, s) => a + s.amount, 0);
                  const yourShare = tx.amount - sumSplits;
                  if (yourShare <= 0.005) return null;
                  return (
                    <div className="text-[11px] text-muted-foreground border-t pt-2">
                      Your share: {formatINR(yourShare)}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Edit note */}
            {tx.editNote && (
              <div className="rounded-lg border bg-amber-50 dark:bg-amber-950/30 p-3 text-xs">
                <span className="font-medium">Edit note:</span> {tx.editNote}
              </div>
            )}

            {/* Receipts / supporting docs */}
            <section>
              <h3 className="text-sm font-semibold mb-2">
                Receipts &amp; supporting documents{" "}
                <span className="font-normal text-muted-foreground">
                  ({attachments.length})
                </span>
              </h3>
              {attachments.length === 0 ? (
                <p className="rounded-lg border bg-card p-4 text-xs text-muted-foreground">
                  No documents attached. Use the Edit button to upload a
                  receipt or supporting file.
                </p>
              ) : (
                <div className="space-y-3">
                  {attachments.map((a) => (
                    <AttachmentPreview key={a.id} attachment={a} />
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {onDeleted && tx && (
            <ConfirmPopover
              title="Delete this transaction?"
              description="Linked subscription / bill / advance state will be reverted."
              confirmLabel="Delete"
              busyLabel="Deleting…"
              busy={deleting}
              onConfirm={async () => {
                setDeleting(true);
                try {
                  // Locked rows (edit window, closed statement, closed
                  // loan) come back 423; Owners/Admins confirm in a
                  // dialog and the DELETE is re-sent with ?force=1.
                  const { res, body, cancelled } =
                    await requestWithLockOverride(
                      (force) =>
                        fetch(
                          `/api/transactions/${tx.id}${force ? "?force=1" : ""}`,
                          { method: "DELETE" },
                        ),
                      confirmOverride,
                      {
                        title: "Delete a locked transaction?",
                        confirmLabel: "Delete anyway",
                      },
                    );
                  if (cancelled) return;
                  if (!res.ok) {
                    toast.error(body.error ?? "Delete failed");
                    throw new Error(body.error ?? "Delete failed");
                  }
                  toast.success("Transaction deleted");
                  onOpenChange(false);
                  onDeleted();
                } finally {
                  setDeleting(false);
                }
              }}
              trigger={
                <Button variant="outline" className="text-destructive">
                  Delete
                </Button>
              }
            />
          )}
          {onEdit && tx && (
            <Button onClick={onEdit} variant="outline">
              Edit
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  label,
  value,
  href,
}: {
  label: string;
  value: string;
  /** Optional deep link — turns the value into a clickable link. */
  href?: string;
}) {
  return (
    <div className="rounded-lg border bg-card p-3">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      {href ? (
        <a
          href={href}
          className="mt-0.5 block truncate text-sm font-medium text-primary hover:underline"
        >
          {value}
        </a>
      ) : (
        <div className="mt-0.5 text-sm font-medium truncate">{value}</div>
      )}
    </div>
  );
}

function AttachmentPreview({
  attachment,
}: {
  attachment: DetailResponse["attachments"][number];
}) {
  const [expanded, setExpanded] = useState(false);
  const isImage = attachment.mimeType.startsWith("image/");
  const isPdf = attachment.mimeType === "application/pdf";

  function downloadFile() {
    if (!attachment.url) {
      toast.error("File preview not available");
      return;
    }
    // Force a download by appending the filename hint. Browsers honour
    // the Content-Disposition from S3 if set, otherwise the link's
    // `download` attribute takes effect for same-origin URLs only —
    // for cross-origin S3, the fetch+blob trick gives us a true save.
    const a = document.createElement("a");
    a.href = attachment.url;
    a.download = attachment.filename;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  return (
    <div className="rounded-lg border bg-card overflow-hidden">
      <div className="flex items-center gap-3 px-3 py-2 border-b bg-muted/20">
        <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium truncate">
            {attachment.filename}
          </div>
          <div className="text-[10px] text-muted-foreground">
            {humanSize(attachment.sizeBytes)} ·{" "}
            {formatDate(attachment.uploadedAt)}
            {attachment.uploadedBy ? ` · by ${attachment.uploadedBy.name}` : ""}
          </div>
        </div>
        {attachment.url && (
          <a
            href={attachment.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center rounded-md border h-8 w-8 hover:bg-muted/40 transition shrink-0"
            title="Open in new tab"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
        <Button
          variant="outline"
          size="sm"
          className="gap-1 shrink-0"
          onClick={downloadFile}
          disabled={!attachment.url}
          title="Download"
        >
          <Download className="h-3.5 w-3.5" /> Download
        </Button>
      </div>
      {attachment.url ? (
        <div className="bg-muted/10">
          {isImage ? (
            // eslint-disable-next-line @next/next/no-img-element -- presigned URL, can't use Next/Image
            <img
              src={attachment.url}
              alt={attachment.filename}
              className={`mx-auto block ${expanded ? "max-h-[60vh]" : "max-h-[260px]"} w-auto cursor-zoom-${expanded ? "out" : "in"} transition`}
              loading="lazy"
              onClick={() => setExpanded((e) => !e)}
            />
          ) : isPdf ? (
            <iframe
              src={attachment.url}
              title={attachment.filename}
              className="block w-full h-[400px] border-0"
            />
          ) : (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              Preview not available for this file type. Use Download to view.
            </div>
          )}
        </div>
      ) : (
        <div className="px-3 py-4 text-xs text-muted-foreground">
          Preview URL unavailable (file storage not configured).
        </div>
      )}
    </div>
  );
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

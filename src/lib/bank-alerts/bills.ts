/**
 * A debit that pays a utility bill or recharges a prepaid connection: the
 * Bills page's connections, for the Fill-in form's "Bill or recharge"
 * choice, and which one the alert most likely paid.
 */
import { prisma } from "@/lib/prisma";
import { canModifyRecord, checkRoutePermission, visibilityFilter } from "@/lib/permissions";
import { utilityKindLabel } from "@/lib/bill-schedule";
import { norm } from "./match";

type Session = Parameters<typeof checkRoutePermission>[0];

export type FormBillProvider = {
  id: string;
  name: string;
  connection: string | null;
  kindLabel: string;
  prepaid: boolean;
  /** Advance held with the provider, which can pay part of a bill. */
  advance: number;
  /** Prepaid: when the plan runs out (YYYY-MM-DD), its usual length, the last recharge. */
  validUntil: string | null;
  validityDays: number | null;
  lastRecharge: number | null;
  /** Recharging changes the connection itself: its owner or an admin only. */
  canRecharge: boolean;
  /** Postpaid: unpaid bills, the one due first first. */
  bills: Array<{
    id: string;
    amount: number;
    billDate: string;
    dueDate: string;
    estimated: boolean;
    /** Its meter readings are already in (from the Bills page). */
    hasReadings: boolean;
  }>;
  /**
   * Postpaid electricity: the meter, for readings typed with the payment —
   * a solar net meter has an export register too; the last bill's current
   * readings become this one's previous.
   */
  meter: { netMetered: boolean; importFrom: number | null; exportFrom: number | null } | null;
};

export type FormBills = {
  providers: FormBillProvider[];
  /** The connection (and bill) the alert most likely paid. */
  suggested: { providerId: string; billId: string | null } | null;
  /** The payee names the suggested connection — enough to open the form on it. */
  confident: boolean;
};

/** Words that say what a connection is, not whose it is. */
const GENERIC = new Set([
  "bill", "bills", "board", "the", "ltd", "limited", "pvt", "private", "prepaid", "postpaid", "mobile", "phone",
  "broadband", "fiber", "fibre", "internet", "electricity", "electric", "water", "gas", "power", "home", "india",
  "connection", "recharge", "plan", "and", "dth", "cable", "services", "service", "office", "house",
]);

/** Names a payee goes by besides the connection's own. */
const ALIASES: string[][] = [
  ["tneb", "tangedco", "tnpdcl", "tamil nadu electricity", "tnebltd"],
  ["tata play", "tata sky", "tatasky", "tataplay"],
  ["jio", "reliance jio", "jiofiber", "jio fiber"],
  ["vodafone", "vodafone idea", "idea", "vi recharge"],
  ["airtel", "bharti airtel", "airtel xstream"],
  ["bsnl", "bharat sanchar"],
  ["act", "act fibernet", "atria convergence"],
];

/** Whether the payee's name is this connection's (or a name it goes by). */
export function payeeNamesProvider(counterparty: string | null, providerName: string): boolean {
  const party = ` ${norm(counterparty ?? "")} `;
  if (party.trim() === "") return false;
  const words = norm(providerName)
    .split(" ")
    .filter((w) => w.length >= 3 && !GENERIC.has(w));
  if (words.some((w) => party.includes(` ${w} `))) return true;
  const name = ` ${norm(providerName)} `;
  return ALIASES.some(
    (group) => group.some((g) => name.includes(` ${g} `)) && group.some((g) => party.includes(` ${g} `)),
  );
}

const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/**
 * The connections this user may pay from the form, with their unpaid bills
 * or validity, and the best guess at which one the alert paid: a connection
 * the payee names (its bill for this amount, else its first unpaid one),
 * else the one unpaid bill — or prepaid plan last recharged — for exactly
 * this amount.
 */
export async function billFormView(
  actor: { workspaceId: string; session: Session },
  alert: { counterparty: string | null; amount: number },
): Promise<FormBills | null> {
  if (!checkRoutePermission(actor.session, "bills", "write").allowed) return null;
  const { ownOnly } = checkRoutePermission(actor.session, "bills", "read");
  const rows = await prisma.utilityProvider.findMany({
    where: { workspaceId: actor.workspaceId, status: "ACTIVE", ...visibilityFilter(actor.session, ownOnly) },
    orderBy: [{ providerName: "asc" }],
    select: {
      id: true,
      kind: true,
      providerName: true,
      connectionNumber: true,
      prepaid: true,
      validUntil: true,
      rechargeValidityDays: true,
      advanceBalance: true,
      ownerUserId: true,
      sharedWithUserIds: true,
      netMetered: true,
    },
  });
  if (!rows.length) return null;
  const ids = rows.map((r) => r.id);
  const prepaidIds = rows.filter((r) => r.prepaid).map((r) => r.id);
  const meterIds = rows.filter((r) => r.kind === "ELECTRICITY" && !r.prepaid).map((r) => r.id);
  const [unpaid, recharges, lastImport, lastExport] = await Promise.all([
    prisma.utilityBill.findMany({
      where: { providerId: { in: ids }, paidAt: null },
      orderBy: [{ dueDate: "asc" }, { billDate: "asc" }],
      select: {
        id: true,
        providerId: true,
        billAmount: true,
        billDate: true,
        dueDate: true,
        estimated: true,
        currentReading: true,
      },
    }),
    prepaidIds.length
      ? prisma.transaction.findMany({
          where: {
            utilityProviderId: { in: prepaidIds },
            utilityBillId: null,
            kind: "UTILITY_BILL",
            type: "EXPENSE",
          },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }],
          distinct: ["utilityProviderId"],
          select: { utilityProviderId: true, amount: true },
        })
      : [],
    // The latest reading on each register — the next bill starts there.
    meterIds.length
      ? prisma.utilityBill.findMany({
          where: { providerId: { in: meterIds }, currentReading: { not: null } },
          orderBy: [{ billDate: "desc" }, { createdAt: "desc" }],
          distinct: ["providerId"],
          select: { providerId: true, currentReading: true },
        })
      : [],
    meterIds.length
      ? prisma.utilityBill.findMany({
          where: { providerId: { in: meterIds }, exportCurrentReading: { not: null } },
          orderBy: [{ billDate: "desc" }, { createdAt: "desc" }],
          distinct: ["providerId"],
          select: { providerId: true, exportCurrentReading: true },
        })
      : [],
  ]);
  const lastRecharge = new Map(recharges.map((t) => [t.utilityProviderId, Number(t.amount)]));
  const importFrom = new Map(lastImport.map((b) => [b.providerId, Number(b.currentReading)]));
  const exportFrom = new Map(lastExport.map((b) => [b.providerId, Number(b.exportCurrentReading)]));

  const providers: FormBillProvider[] = rows.map((r) => ({
    id: r.id,
    name: r.providerName,
    connection: r.connectionNumber,
    kindLabel: utilityKindLabel(r.kind),
    prepaid: r.prepaid,
    advance: Number(r.advanceBalance),
    validUntil: ymd(r.validUntil),
    validityDays: r.rechargeValidityDays,
    lastRecharge: lastRecharge.get(r.id) ?? null,
    canRecharge: canModifyRecord(actor.session, r),
    bills: r.prepaid
      ? []
      : unpaid
          .filter((b) => b.providerId === r.id)
          .map((b) => ({
            id: b.id,
            amount: Number(b.billAmount),
            billDate: ymd(b.billDate)!,
            dueDate: ymd(b.dueDate)!,
            estimated: b.estimated,
            hasReadings: b.currentReading != null,
          })),
    meter: meterIds.includes(r.id)
      ? {
          netMetered: r.netMetered,
          importFrom: importFrom.get(r.id) ?? null,
          exportFrom: exportFrom.get(r.id) ?? null,
        }
      : null,
  }));

  const paysFor = (p: FormBillProvider) => p.bills.find((b) => same(b.amount, alert.amount)) ?? null;
  const named = providers.filter((p) => payeeNamesProvider(alert.counterparty, p.name));
  // Several of one company's connections (two Airtel numbers): the one with
  // a bill, or last recharge, for this amount.
  const byName =
    named.find((p) => paysFor(p) || (p.prepaid && p.lastRecharge != null && same(p.lastRecharge, alert.amount))) ??
    (named.length === 1 ? named[0] : null);
  if (byName) {
    return {
      providers,
      suggested: { providerId: byName.id, billId: byName.prepaid ? null : (paysFor(byName) ?? byName.bills[0])?.id ?? null },
      confident: true,
    };
  }
  const billMatches = providers.flatMap((p) => p.bills.filter((b) => same(b.amount, alert.amount)).map((b) => ({ p, b })));
  if (billMatches.length === 1) {
    return { providers, suggested: { providerId: billMatches[0].p.id, billId: billMatches[0].b.id }, confident: false };
  }
  const plans = providers.filter((p) => p.prepaid && p.lastRecharge != null && same(p.lastRecharge, alert.amount));
  if (plans.length === 1) return { providers, suggested: { providerId: plans[0].id, billId: null }, confident: false };
  return { providers, suggested: null, confident: false };
}

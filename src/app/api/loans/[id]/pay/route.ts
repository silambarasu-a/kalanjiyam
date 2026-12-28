import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { assertWorkspaceAccount, requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { canAccessRecord } from "@/lib/permissions";
import { loanPaymentSchema } from "@/lib/validators-domain";
import {
  splitPayment,
  advanceByCycle,
  type LoanFrequency,
} from "@/lib/loan-math";
import {
  accrualAnchor,
  applyPaymentBankStyle,
  equalPrincipalAccrued,
  equalPrincipalDue,
  isEmiPrepayment,
  recalculatedEmi,
  retiresScheduledInstalment,
  splitEqualPrincipalPayment,
  type BankStyleSplit,
  type EqualPrincipalEntry,
} from "@/lib/loan-accrual";
import { nextStatementDueDate } from "@/lib/statement-period";
import {
  TransactionType,
  TransactionKind,
  LoanLedgerKind,
  MemberChargeStatus,
  MemberChargeType,
} from "@/generated/prisma/client";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[loan/pay]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

function featureForSource(source: string) {
  return source === "BANK" ? "bank_loans" : source === "CARD_EMI" ? "card_emi" : "hand_loans";
}

/**
 * Post an EMI / principal payment against a loan. Creates an EXPENSE
 * transaction and decrements Loan.outstanding by the principal portion
 * (or full amount if the split isn't supplied).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const loan = await prisma.loan.findUnique({
      where: { id },
      include: {
        lenderContact: { select: { name: true } },
        // Needed to resolve the accrual anchor — the date interest is already
        // settled up to. Only repayments move that mark.
        ledgerEntries: {
          where: { kind: LoanLedgerKind.REPAYMENT },
          select: {
            paidAt: true,
            periodTo: true,
            interestAmount: true,
            principalAmount: true,
          },
        },
      },
    });
    if (!loan) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const ctx = await requireWorkspace(featureForSource(loan.source), "write");
    const session = await auth();
    if (loan.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    // Money you lent out moves the other way and has no EMI to split against —
    // /settle handles it. Rejected rather than redirected so a mis-wired client
    // can't post an EXPENSE against a receivable.
    if (loan.direction === "LENT") {
      return NextResponse.json(
        { error: "This is money you lent — record a settlement instead." },
        { status: 400 },
      );
    }
    // A bullet loan has no instalment to split against — /settle takes the
    // user-entered interest instead. Mirrors /settle's rejection of EMI loans,
    // so a mis-wired client can never force the amortization formula onto a
    // loan whose parties never agreed to one. Reachable since bullet mode
    // opened up to BANK loans (gold / overdraft), not just hand loans.
    if (loan.repaymentMode === "AD_HOC") {
      return NextResponse.json(
        { error: "This loan has no EMI — record a settlement instead." },
        { status: 400 },
      );
    }
    const body = await request.json();
    const parsed = loanPaymentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const data = parsed.data;

    // An account sent with the payment has to be this workspace's and one
    // the caller may use — balances are summed by account alone.
    await assertWorkspaceAccount(ctx.workspaceId, data.accountId, session);
    let resolvedAccountId: string | null = data.accountId ?? null;
    if (data.cardId) {
      const card = await prisma.card.findUnique({ where: { id: data.cardId } });
      if (!card || card.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Card not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, card)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      resolvedAccountId = card.accountId ?? resolvedAccountId;
    }
    // Someone else paid this instalment. Same workspace-scope check as
    // POST /api/transactions — without it a contact id from another
    // workspace would raise a MemberCharge that bridges workspaces.
    const paidByContactId = data.paidByContactId ?? null;
    if (paidByContactId) {
      const contact = await prisma.contact.findUnique({
        where: { id: paidByContactId },
        select: { workspaceId: true },
      });
      if (!contact || contact.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Contact not found" }, { status: 404 });
      }
    }
    if (!resolvedAccountId && !paidByContactId) {
      return NextResponse.json(
        { error: "Pick an account, card, or the contact who paid" },
        { status: 400 },
      );
    }
    // Defaults to "I'll repay them" — the common case when a friend covers
    // an EMI — unless the client explicitly marked it a gift.
    const chargeType: MemberChargeType = paidByContactId
      ? data.memberChargeType === "GIFT"
        ? MemberChargeType.GIFT
        : MemberChargeType.RECOVERABLE
      : MemberChargeType.NONE;

    // Auto-split when the client didn't supply principal/interest portions.
    //
    // Interest is charged for the days that actually elapsed since the last
    // settled date, pro-rated over the cycle — the way a bank does it. The old
    // formula-only split (`outstanding · periodicRate`, no date input) billed a
    // whole cycle no matter when the payment landed, so a YEARLY gold loan paid
    // a month in was charged a full year of interest and almost nothing reached
    // the principal.
    //
    // CARD_EMI deliberately keeps the formula split: the issuer bills a fixed
    // instalment and a fixed interest charge per statement cycle, and paying
    // early doesn't reduce either. Recomputing it here would make the app
    // disagree with the statement it's supposed to mirror.
    const annualRate = loan.interestRate ? Number(loan.interestRate) : 0;
    const gstPct = loan.gstOnInterest ? Number(loan.gstOnInterest) : null;
    const emiHint = loan.emiAmount ? Number(loan.emiAmount) : data.amount;
    const frequency = (loan.frequency ?? "MONTHLY") as LoanFrequency;
    const outstandingNow = Number(loan.outstanding);
    const isCardEmi = loan.source === "CARD_EMI";
    const paidAtDate = new Date(data.paidAt);

    const anchor = isCardEmi
      ? null
      : accrualAnchor({
          startedAt: loan.startedAt,
          nextDueDate: loan.nextDueDate,
          frequency,
          entries: loan.ledgerEntries.map((e) => ({
            paidAt: e.paidAt,
            periodTo: e.periodTo,
            interestAmount: Number(e.interestAmount),
          })),
        });

    // An equal-principal loan has no EMI to split against: the instalment
    // that is due repays its fixed slice of principal and the rest is
    // interest; an extra payment goes wholly to principal; any other payment
    // settles the interest accrued on actual days first (see
    // `splitEqualPrincipalPayment`).
    const isEqualPrincipal = loan.repaymentMode === "EQUAL_PRINCIPAL";
    const principalSlice = isEqualPrincipal ? Number(loan.principalInstalment ?? 0) : 0;
    // An extra payment (a part-prepayment the user marked as such) is on top
    // of the schedule: it is never the scheduled instalment and leaves the
    // due date alone, on any instalment loan.
    const isExtraPayment = data.extraPayment === true;
    const epEntries: EqualPrincipalEntry[] = loan.ledgerEntries.map((e) => ({
      paidAt: e.paidAt,
      periodTo: e.periodTo,
      interestAmount: Number(e.interestAmount),
      principalAmount: Number(e.principalAmount),
    }));
    const epAccrued =
      isEqualPrincipal && anchor
        ? equalPrincipalAccrued({
            outstanding: outstandingNow,
            annualRate,
            startedAt: loan.startedAt,
            nextDueDate: loan.nextDueDate,
            frequency,
            entries: epEntries,
            to: paidAtDate,
          })
        : null;
    const epSplit = epAccrued
      ? splitEqualPrincipalPayment({
          amount: data.amount,
          outstanding: outstandingNow,
          principalInstalment: principalSlice,
          instalment: loan.emiAmount ? Number(loan.emiAmount) : null,
          nextDueDate: loan.nextDueDate,
          frequency,
          paidAt: paidAtDate,
          extra: isExtraPayment,
          accrued: epAccrued.interest,
          days: epAccrued.days,
        })
      : null;

    const accrued: BankStyleSplit | null = epSplit
      ? {
          days: epSplit.days,
          cycleDays: epSplit.days,
          fraction: 1,
          interest: epSplit.interest,
          gst: 0,
          principal: epSplit.principal,
          shortfall: epSplit.shortfall,
          excess: epSplit.excess,
        }
      : anchor
        ? applyPaymentBankStyle({
            amount: data.amount,
            outstanding: outstandingNow,
            annualRate,
            frequency,
            gstOnInterestPct: gstPct,
            from: anchor,
            to: paidAtDate,
          })
        : null;

    const suggested = accrued
      ? { interest: accrued.interest, gst: accrued.gst, principal: accrued.principal }
      : // Untouched formula split — CARD_EMI must keep splitting exactly as it
        // did, including the principal figure the due-date roll below tests
        // against.
        splitPayment(
          outstandingNow,
          annualRate,
          Math.min(emiHint, data.amount),
          frequency,
          gstPct
        );

    // You can't overpay a loan. The old code clamped principal at the
    // outstanding and let the surplus vanish into a larger EXPENSE row, leaving
    // the account balance short with nothing to show for it. Only checked on
    // the auto-split path — an explicit override is the user telling us exactly
    // where the money went. Rupee tolerance absorbs rounding on a final EMI.
    const usingAutoSplit =
      data.principalPortion == null &&
      data.interestPortion == null &&
      data.gstPortion == null;
    if (accrued && usingAutoSplit && accrued.excess > 1) {
      const payoff = outstandingNow + accrued.interest + accrued.gst;
      return NextResponse.json(
        {
          error: `That's ₹${accrued.excess.toFixed(2)} more than this loan owes. Pay ₹${payoff.toFixed(2)} to close it in full.`,
        },
        { status: 400 },
      );
    }

    const interestPortion =
      data.interestPortion != null ? data.interestPortion : suggested.interest;
    const gstPortion =
      data.gstPortion != null ? data.gstPortion : suggested.gst;
    // Clamped at the outstanding so the stored split can never claim more
    // principal than the loan had left — the ledger entry is what a later
    // delete or edit reverses, so an inflated figure here would over-restore
    // the balance.
    const principalDrop = Math.min(
      outstandingNow,
      data.principalPortion != null
        ? data.principalPortion
        : Math.max(0, data.amount - interestPortion - gstPortion),
    );

    const newOutstanding = Math.max(0, outstandingNow - principalDrop);

    // Advance nextDueDate by one cycle when the principal portion covers
    // (close to) one full EMI principal. Heuristic, but matches what banks
    // do — partial pre-payments don't shift the schedule.
    //
    // The CREDIT_CARD_LOAN kind advances along the linked card's billing
    // cycle — the next due is the statement due date one cycle after the
    // current one, not a fixed monthly anniversary. We advance from the
    // current due date (+1 day) rather than the payment date so paying
    // early or late doesn't shift the schedule.
    // Per-loan overrides win over the linked card's account values.
    let cardStatement: { statementDate: number | null; gracePeriod: number | null } | null = null;
    if (loan.kind === "CREDIT_CARD_LOAN" && loan.cardId) {
      const card = await prisma.card.findUnique({
        where: { id: loan.cardId },
        include: {
          account: { select: { statementDate: true, gracePeriod: true } },
        },
      });
      cardStatement = card?.account
        ? { statementDate: card.account.statementDate, gracePeriod: card.account.gracePeriod }
        : null;
    }
    const effectiveStatementDate =
      loan.kind === "CREDIT_CARD_LOAN"
        ? loan.loanStatementDate ?? cardStatement?.statementDate ?? null
        : null;
    const effectiveGracePeriod =
      loan.kind === "CREDIT_CARD_LOAN"
        ? loan.loanGracePeriod ?? cardStatement?.gracePeriod ?? 0
        : 0;
    const nextDue = (() => {
      if (!loan.nextDueDate) return loan.nextDueDate;
      if (newOutstanding <= 0) return null;
      // Did this payment actually retire a scheduled instalment?
      //
      // The old test — principal covered ~all of the formula's principal
      // portion — is meaningless once the split is time-aware: an early
      // part-payment accrues little interest and so lands a large principal
      // portion, which would have rolled the due date forward for a payment
      // that settled nothing. Now it takes a full instalment's worth of cash
      // landing in the back half of the cycle this due date closes (or after
      // it). A part-prepayment leaves the due date where it is, which is what
      // banks do.
      //
      // The time test is against the schedule, NOT `accrued.fraction`: that
      // runs from the previous payment's date, so a previous instalment
      // recorded a day late made the next on-time one measure 30/31 of a
      // cycle, the roll was refused, and the loan stuck a cycle behind (see
      // `retiresScheduledInstalment`).
      //
      // CARD_EMI has no accrual (fixed statement instalment), so it keeps the
      // original principal-based test.
      // An extra payment is on top of the schedule by definition.
      if (isExtraPayment) return loan.nextDueDate;
      const fullEmiPaid = accrued
        ? retiresScheduledInstalment({
            amount: data.amount,
            emiAmount: emiHint,
            nextDueDate: loan.nextDueDate,
            frequency,
            paidAt: paidAtDate,
          })
        : principalDrop >= suggested.principal * 0.99;
      if (!fullEmiPaid) return loan.nextDueDate;
      if (
        loan.kind === "CREDIT_CARD_LOAN" &&
        effectiveStatementDate != null
      ) {
        // +1 day so the on-or-after lookup lands on the NEXT cycle's due
        // date rather than returning the current due date unchanged.
        return nextStatementDueDate(
          new Date(loan.nextDueDate.getTime() + 24 * 60 * 60 * 1000),
          effectiveStatementDate,
          effectiveGracePeriod,
        );
      }
      return advanceByCycle(new Date(loan.nextDueDate), frequency, 1);
    })();

    // Re-amortize what's left over the cycles remaining to maturity — but only
    // when this payment actually prepaid principal (see `isEmiPrepayment`). A
    // part-prepayment keeps the tenure and lowers the EMI (the chosen policy);
    // a scheduled EMI payment leaves the instalment exactly as it was.
    // `tenure` and `maturityAt` are never touched here.
    //
    // Skipped for CARD_EMI — the issuer's instalment is contractual, and
    // rewriting it would misreport the statement.
    //
    // Never for an equal-principal loan: it has no EMI to re-amortize. Its
    // `emiAmount` is the instalment coming up, set just below.
    const newEmi =
      !isCardEmi &&
      !isEqualPrincipal &&
      newOutstanding > 0 &&
      isEmiPrepayment({
        amount: data.amount,
        emiAmount: loan.emiAmount ? Number(loan.emiAmount) : null,
        cyclesCovered: accrued?.fraction ?? 1,
      })
        ? recalculatedEmi({
            outstanding: newOutstanding,
            annualRate,
            frequency,
            maturityAt: loan.maturityAt,
            asOf: paidAtDate,
          })
        : null;

    // The period the payment's interest covers. A scheduled equal-principal
    // instalment settles interest up to its due date whichever day the debit
    // landed on, so the next cycle is charged from there.
    const settledTo =
      epSplit?.scheduled && usingAutoSplit && loan.nextDueDate
        ? loan.nextDueDate
        : paidAtDate;
    // Equal principal: the instalment now due — one slice of what is left
    // plus the interest unsettled by its due date. Rewritten after every
    // payment, since each one moves the balance; this payment is part of the
    // history it is worked from.
    const nextInstalment =
      isEqualPrincipal && principalSlice > 0 && newOutstanding > 0 && nextDue
        ? equalPrincipalDue({
            outstanding: newOutstanding,
            annualRate,
            principalInstalment: principalSlice,
            startedAt: loan.startedAt,
            nextDueDate: nextDue,
            frequency,
            entries: [
              ...epEntries,
              {
                paidAt: paidAtDate,
                periodTo: anchor ? settledTo : null,
                interestAmount: interestPortion,
                principalAmount: principalDrop,
              },
            ],
          }).total
        : null;

    const description = `Loan payment · ${loan.lenderContact?.name ?? loan.lender}${data.notes ? ` · ${data.notes}` : ""}`;

    const created = await prisma.$transaction(async (tx) => {
      const txn = await tx.transaction.create({
        data: {
          ...(data.clientId ? { id: data.clientId } : {}),
          workspaceId: ctx.workspaceId,
          type: TransactionType.EXPENSE,
          kind: TransactionKind.LOAN_PAYMENT,
          amount: data.amount,
          description,
          date: new Date(data.paidAt),
          // Null when a contact paid: none of the owner's money moved, so no
          // balance may change. The contact link is what the transactions
          // list and the contact's page render in place of the account.
          accountId: resolvedAccountId,
          cardId: data.cardId ?? null,
          paidByContactId,
          memberChargeType: chargeType,
          loanId: id,
          userId: ctx.userId,
          createdByUserId: ctx.userId,
        },
      });
      // "Contact paid my EMI and I'll pay them back" → a USER_OWES charge, the
      // same obligation POST /api/transactions raises for any contact-paid
      // expense, so it settles through the contact's page like the rest.
      // Linked by sourceTransactionId so deleting this payment can find it
      // exactly instead of matching on amount.
      if (paidByContactId && chargeType === MemberChargeType.RECOVERABLE) {
        await tx.memberCharge.create({
          data: {
            workspaceId: ctx.workspaceId,
            beneficiaryContactId: paidByContactId,
            amount: data.amount,
            status: MemberChargeStatus.OUTSTANDING,
            direction: "USER_OWES",
            sourceTransactionId: txn.id,
            notes: description,
          },
        });
      }
      // Persist the split. Until this table existed the principal/interest
      // breakdown was computed here, returned in the response, and thrown
      // away — so reversal had to re-derive the principal with
      // `reverseLoanPaymentPrincipal`, which its own doc comment calls
      // approximate whenever the split was manually overridden. Storing it
      // makes deleting or editing this payment restore the outstanding
      // exactly, and makes "interest actually paid" a recorded fact rather
      // than something three different files each back-derive.
      await tx.loanLedgerEntry.create({
        data: {
          workspaceId: ctx.workspaceId,
          loanId: id,
          kind: LoanLedgerKind.REPAYMENT,
          principalAmount: principalDrop,
          interestAmount: interestPortion,
          gstAmount: gstPortion,
          amount: data.amount,
          paidAt: paidAtDate,
          // The period this payment's interest covers. Without it the next
          // payment has no anchor and would re-accrue from the loan's start.
          periodFrom: anchor,
          periodTo: anchor ? settledTo : null,
          transactionId: txn.id,
          notes: data.notes ?? null,
          createdByUserId: ctx.userId,
        },
      });
      await tx.loan.update({
        where: { id },
        data: {
          outstanding: newOutstanding,
          nextDueDate: nextDue,
          ...(nextInstalment != null
            ? { emiAmount: nextInstalment }
            : newEmi != null
              ? { emiAmount: newEmi }
              : {}),
          active: newOutstanding > 0 ? loan.active : false,
          foreclosedAt:
            newOutstanding === 0 && loan.active ? new Date() : loan.foreclosedAt,
        },
      });
      return txn;
    });

    return NextResponse.json({
      ok: true,
      transactionId: created.id,
      outstanding: newOutstanding,
      split: {
        principal: principalDrop,
        interest: interestPortion,
        gst: gstPortion,
      },
      accrual: accrued
        ? {
            anchor: anchor!.toISOString(),
            days: Math.round(accrued.days),
            fraction: accrued.fraction,
          }
        : null,
      emiAmount: newEmi,
      // Equal-principal loans: what the next instalment comes to.
      nextInstalment,
      nextDueDate: nextDue ? nextDue.toISOString() : null,
    });
  } catch (e) {
    return err(e);
  }
}

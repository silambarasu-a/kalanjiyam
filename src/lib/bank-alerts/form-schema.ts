import { z } from "zod";

/** The Fill-in form's submit body — the same from Telegram and from the web page. */
export const formSubmitSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip") }),
  z.object({
    action: z.literal("record"),
    source: z.string().regex(/^(account|card):[0-9a-f-]{36}$/, "Pick an account or card"),
    kind: z.enum(["expense", "transfer", "card", "contact", "invest", "bill"]).optional(),
    contactId: z.string().uuid("Pick the contact").optional(),
    purpose: z.enum(["owed", "settle", "none"]).optional(),
    leftover: z.enum(["OBLIGATION", "GIFT", "ADVANCE"]).optional(),
    investmentId: z.union([z.literal("new"), z.string().uuid()]).optional(),
    /** With investmentId "new": what the new holding is, what it's called and where it's held. */
    newHolding: z
      .object({
        kind: z.enum(["MUTUAL_FUND", "SIP", "STOCK"]),
        name: z.string().trim().min(2, "Name the new holding").max(120),
        walletId: z.string().uuid().nullable(),
        schemeCode: z.string().regex(/^\d{3,8}$/, "Pick the fund from the list").nullable().optional(),
        symbol: z.string().trim().regex(/^[A-Za-z0-9&.\-^]{1,24}$/, "Pick the stock from the list").nullable().optional(),
        exchange: z.string().max(12).nullable().optional(),
      })
      .optional(),
    /** A bank debit bought from a wallet: what the buy cost. */
    cost: z.number().finite().positive("Enter what the purchase cost").max(1e10).optional(),
    units: z.number().finite().positive("Enter the units").max(1e9).optional(),
    price: z.number().finite().positive("Enter the NAV").max(1e9).optional(),
    other: z.string().regex(/^account:[0-9a-f-]{36}$/, "Pick the other account").optional(),
    cardId: z.string().uuid("Pick the credit card you paid").optional(),
    /** Card payment: points / cashback that paid part of the bill on top of the bank's debit. */
    reward: z.number().finite().nonnegative().max(1e9).optional(),
    /** A bill or recharge: the connection, and the bill paid or the plan's validity. */
    bill: z
      .object({
        providerId: z.string().uuid("Pick the connection this paid"),
        billId: z.union([z.literal("new"), z.string().uuid()]).optional(),
        billDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid bill date").optional(),
        useAdvance: z.boolean().optional(),
        validityDays: z.number().int("Enter the validity in whole days").min(1).max(3650).optional(),
        extendFromCurrent: z.boolean().optional(),
        /** An electricity bill's meter readings; the export pair on a solar net meter. */
        readings: z
          .object({
            previousReading: z.number().nonnegative("Meter readings can't be negative").max(99_999_999).nullable().optional(),
            currentReading: z.number().nonnegative("Meter readings can't be negative").max(99_999_999).nullable().optional(),
            exportPreviousReading: z.number().nonnegative("Meter readings can't be negative").max(99_999_999).nullable().optional(),
            exportCurrentReading: z.number().nonnegative("Meter readings can't be negative").max(99_999_999).nullable().optional(),
          })
          .optional(),
      })
      .optional(),
    closePairId: z.string().uuid().optional(),
    amount: z.number().finite().positive("Enter an amount more than ₹0").max(1e10).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid date").optional(),
    categoryId: z.string().uuid().nullable(),
    /** A vehicle expense: the vehicle, and for fuel the fill's quantity and odometer. */
    vehicleId: z.string().uuid().optional(),
    fuelQuantity: z.number().finite().positive("Enter the quantity filled").max(10_000).optional(),
    fuelOdometer: z.number().int().nonnegative().max(99_999_999).optional(),
    /** A medical expense: the visit it belongs to — one on record, or a new one for a patient at a hospital. */
    medical: z
      .object({
        recordId: z.string().uuid().optional(),
        stage: z.enum(["PRE", "DURING", "POST"]).optional(),
        new: z
          .object({
            patientContactId: z.string().uuid("Pick the patient"),
            hospitalId: z.string().uuid().optional(),
            hospitalName: z.string().trim().min(1, "Name the hospital").max(120).optional(),
            hospitalKind: z.enum(["HOSPITAL", "CLINIC", "LAB", "PHARMACY", "OTHER"]).optional(),
            kind: z.enum(["CHECKUP", "HOSPITALIZATION"]),
            purpose: z.string().trim().min(1, "Say what the visit was for").max(60),
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid visit date"),
          })
          .optional(),
      })
      .optional(),
    description: z.string().max(200),
    splits: z
      .array(
        z.object({
          contactId: z.string().uuid(),
          amount: z.number().finite().nonnegative(),
          isRecoverable: z.boolean(),
        }),
      )
      .max(50),
    recordAnyway: z.boolean().optional(),
  }),
]);

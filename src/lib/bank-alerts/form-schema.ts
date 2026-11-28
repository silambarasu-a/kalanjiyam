import { z } from "zod";

/** The Fill-in form's submit body — the same from Telegram and from the web page. */
export const formSubmitSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip") }),
  z.object({
    action: z.literal("record"),
    source: z.string().regex(/^(account|card):[0-9a-f-]{36}$/, "Pick an account or card"),
    kind: z.enum(["expense", "transfer", "card", "contact"]).optional(),
    contactId: z.string().uuid("Pick the contact").optional(),
    purpose: z.enum(["owed", "settle", "none"]).optional(),
    leftover: z.enum(["OBLIGATION", "GIFT", "ADVANCE"]).optional(),
    other: z.string().regex(/^account:[0-9a-f-]{36}$/, "Pick the other account").optional(),
    cardId: z.string().uuid("Pick the credit card you paid").optional(),
    closePairId: z.string().uuid().optional(),
    amount: z.number().finite().positive("Enter an amount more than ₹0").max(1e10).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid date").optional(),
    categoryId: z.string().uuid().nullable(),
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

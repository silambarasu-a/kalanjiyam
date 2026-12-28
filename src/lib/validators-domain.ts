import { z } from "zod";
import { BROKERAGE_CURRENCIES } from "@/lib/brokerage";

export const familyCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  relationship: z.string().trim().max(40).optional(),
  dob: z.string().optional(),
  userId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  favorite: z.boolean().optional(),
});

export const familyUpdateSchema = familyCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

export const categoryCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  types: z
    .array(z.enum(["INCOME", "EXPENSE", "INVESTMENT", "HAND_LOAN", "TRANSFER"]))
    .min(1),
  group: z.string().trim().max(40).optional().nullable(),
  icon: z.string().trim().max(40).optional().nullable(),
  // Two-level hierarchy: leave unset for top-level groups; set to the
  // id of an existing top-level Category for child categories. The API
  // enforces that the referenced parent itself has parentCategoryId =
  // null and that its `types` is a superset of the child's.
  parentCategoryId: z.string().min(1).max(64).optional().nullable(),
});

export const categoryUpdateSchema = categoryCreateSchema.partial();

const accountKindEnum = z.enum(["BANK", "CASH", "CARD", "WALLET", "BROKERAGE"]);

export const accountCreateSchema = z.object({
  kind: accountKindEnum,
  name: z.string().trim().min(1).max(80),
  // Always INR — for a foreign-currency brokerage wallet this is the rupee
  // value of `openingFxBalance`.
  openingBalance: z.number().finite().default(0),
  // Brokerage-only fields; the routes ignore them for every other kind.
  currency: z.enum(BROKERAGE_CURRENCIES).optional(),
  /** Opening balance in the wallet's own currency (foreign wallets only). */
  openingFxBalance: z.number().finite().nonnegative().optional().nullable(),
  dematNumber: z.string().trim().max(40).optional().nullable(),
  brokerClientId: z.string().trim().max(60).optional().nullable(),
  creditLimit: z.number().finite().optional().nullable(),
  statementDate: z.number().int().min(1).max(31).optional().nullable(),
  gracePeriod: z.number().int().min(0).max(60).optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
  ownerContactId: z.string().uuid().optional().nullable(),
  sharedWithUserIds: z.array(z.string().uuid()).optional(),
});

export const accountUpdateSchema = accountCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

const cardKindEnum = z.enum(["DEBIT", "CREDIT"]);
const cardNetworkEnum = z.enum(["VISA", "MASTERCARD", "RUPAY", "AMEX", "DINERS", "OTHER"]);
const cardLimitModeEnum = z.enum(["SOLO", "SHARED"]);

export const cardCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: cardKindEnum,
  network: cardNetworkEnum.optional().default("OTHER"),
  supportsUpi: z.boolean().optional().default(false),
  last4: z.string().trim().max(4).optional().nullable(),
  parentAccountId: z.string().uuid().optional().nullable(),
  parentCardId: z.string().uuid().optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  limitMode: cardLimitModeEnum.optional().default("SOLO"),
  ownerUserId: z.string().uuid().optional().nullable(),
  ownerContactId: z.string().uuid().optional().nullable(),
  sharedWithUserIds: z.array(z.string().uuid()).optional(),
  creditLimit: z.number().finite().optional().nullable(),
  statementDate: z.number().int().min(1).max(31).optional().nullable(),
  gracePeriod: z.number().int().min(0).max(60).optional().nullable(),
  /** Existing outstanding on a CREDIT card at the time of creation. */
  openingBalance: z.number().nonnegative().optional().nullable(),
  /** Pre-existing bill due date for an already-generated statement. */
  nextBillDue: z.string().optional().nullable(),
  /** Pre-existing bill amount paired with nextBillDue. */
  nextBillAmount: z.number().nonnegative().optional().nullable(),
});

export const cardUpdateSchema = cardCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

/**
 * Hand-correct an already-materialised CardStatement. At least one of
 * `totalDue` / `dueDate` must be provided. Once applied, the materializer
 * will leave this row alone on subsequent runs.
 */
export const cardStatementEditSchema = z
  .object({
    totalDue: z.number().nonnegative().optional(),
    dueDate: z.string().optional(),
  })
  .refine(
    (o) => o.totalDue !== undefined || o.dueDate !== undefined,
    { message: "Provide totalDue or dueDate" },
  );

const transactionKindEnum = z.enum([
  "SALARY",
  "INTEREST",
  "AGRI_INCOME",
  "LEASE_INCOME",
  "OTHER_INCOME",
  "HOUSEHOLD",
  "GROCERY",
  "FARM_DEV",
  "WAGE",
  "FEED",
  "VACCINATION",
  "INVESTMENT",
  "LOAN_PAYMENT",
  "OTHER_EXPENSE",
  "REFUND",
]);

export const transactionSplitInputSchema = z.object({
  contactId: z.string().uuid(),
  amount: z.number().nonnegative(),
  sharePercent: z.number().min(0).max(100).optional().nullable(),
  isRecoverable: z.boolean().default(false),
  notes: z.string().trim().max(200).optional().nullable(),
});

export const transactionCreateSchema = z
  .object({
    // Optional client-minted UUID. When supplied, used as the row's id
    // so the instant-upload flow's draft attachments link without a
    // second round-trip. Server ignores if omitted (Prisma generates).
    clientId: z.string().uuid().optional().nullable(),
    type: z.enum(["INCOME", "EXPENSE", "INVESTMENT"]),
    kind: transactionKindEnum.optional().nullable(),
    amount: z.number().positive(),
    description: z.string().trim().min(1).max(200),
    date: z.string(),
    categoryId: z.string().uuid().optional().nullable(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    workerId: z.string().uuid().optional().nullable(),
    cropBatchId: z.string().uuid().optional().nullable(),
    livestockBatchId: z.string().uuid().optional().nullable(),
    loanId: z.string().uuid().optional().nullable(),
    investmentId: z.string().uuid().optional().nullable(),
    investmentAction: z.enum(["BUY", "SELL"]).optional().nullable(),
    // When paying an insurance premium via the transaction dialog, the
    // caller passes the InvestmentReminder it's clearing so the route can
    // mark it CONFIRMED (instead of leaving a stale UPCOMING due). Optional
    // — ad-hoc premium pays without a specific reminder still advance the
    // policy's nextDueDate and confirm the earliest matching reminder.
    reminderId: z.string().uuid().optional().nullable(),
    // Paying an insurance premium in installments (EMI). `amount` is the
    // per-installment figure paid now (installment #1); the route seeds the
    // remaining installments as their own upcoming reminders. Only honoured
    // for INSURANCE BUY transactions.
    premiumEmi: z
      .object({
        installments: z.number().int().min(2).max(120),
        frequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "YEARLY"]),
      })
      .optional()
      .nullable(),
    investmentQty: z.number().positive().optional().nullable(),
    investmentPrice: z.number().positive().optional().nullable(),
    exchangeRate: z.number().positive().optional().nullable(),
    refundForTransactionId: z.string().uuid().optional().nullable(),
    beneficiaryContactId: z.string().uuid().optional().nullable(),
    memberChargeType: z.enum(["NONE", "RECOVERABLE", "GIFT"]).optional().default("NONE"),
    // When the workspace owner is recording an EXPENSE that a contact
    // actually paid (e.g. a friend covered dinner). No account / card
    // balance moves. When memberChargeType=RECOVERABLE, a MemberCharge
    // with direction=USER_OWES is created so the user can settle later.
    paidByContactId: z.string().uuid().optional().nullable(),
    vehicleId: z.string().uuid().optional().nullable(),
    claimId: z.string().uuid().optional().nullable(),
    medicalRecordId: z.string().uuid().optional().nullable(),
    hospitalizationStage: z.enum(["PRE", "DURING", "POST"]).optional().nullable(),
    eventId: z.string().uuid().optional().nullable(),
    // Fuel-fill metadata: optional. Unit is a short symbol ("L" /
    // "kWh" / "kg" / "m3") derived client-side from the vehicle's
    // fuelType at time of entry — stored so historical mileage calcs
    // remain correct if the vehicle is converted to a different fuel.
    fuelQuantity: z.number().positive().max(10_000).optional().nullable(),
    fuelUnit: z.string().trim().min(1).max(8).optional().nullable(),
    fuelOdometer: z.number().int().nonnegative().max(99_999_999).optional().nullable(),
    goldForm: z
      .enum(["ORNAMENT", "COIN", "BAR", "BISCUIT", "JEWELLERY_MAKING"])
      .optional()
      .nullable(),
    splits: z.array(transactionSplitInputSchema).max(50).optional().default([]),
  })
  .refine(
    (d) => !!d.accountId || !!d.cardId || !!d.paidByContactId,
    {
      message: "Pick an account, a card, or a contact who paid for it",
      path: ["accountId"],
    },
  )
  .refine(
    (d) => !d.paidByContactId || (!d.accountId && !d.cardId),
    {
      message:
        "When a contact paid for it, leave account and card empty — no balance moves on your side",
      path: ["paidByContactId"],
    },
  )
  .refine(
    (d) => !d.paidByContactId || d.type === "EXPENSE",
    {
      message: "Only expenses can be paid by a contact",
      path: ["paidByContactId"],
    },
  )
  .refine(
    (d) => !(d.paidByContactId && d.splits.length > 0),
    {
      message:
        "Splits and 'paid by contact' don't combine — pick one. If a friend paid AND others share the cost, record their settlements separately on the contact pages.",
      path: ["paidByContactId"],
    },
  )
  .refine(
    (d) =>
      !(
        d.memberChargeType === "RECOVERABLE" &&
        !d.beneficiaryContactId &&
        !d.paidByContactId &&
        d.splits.length === 0
      ),
    {
      // Three valid RECOVERABLE shapes:
      //   1. Single-beneficiary expense (legacy)     → beneficiaryContactId
      //   2. Multi-contact split with isRecoverable  → splits[]
      //   3. Contact-paid-for-me expense (new flow)  → paidByContactId
      // The refine only fires when NONE of these are present.
      message:
        "Pick a beneficiary, contact who paid, or a split for recoverable charges",
      path: ["beneficiaryContactId"],
    },
  )
  .refine((d) => d.splits.length === 0 || d.type === "EXPENSE", {
    message: "Splits are only allowed on expenses",
    path: ["splits"],
  })
  .refine(
    (d) => {
      if (d.splits.length === 0) return true;
      const sum = d.splits.reduce((s, x) => s + x.amount, 0);
      return sum <= d.amount + 0.005;
    },
    { message: "Splits cannot exceed transaction total", path: ["splits"] },
  )
  .refine(
    (d) => new Set(d.splits.map((s) => s.contactId)).size === d.splits.length,
    { message: "Each contact can appear only once in splits", path: ["splits"] },
  )
  .refine((d) => d.type !== "INVESTMENT" || (!!d.investmentId && !!d.investmentAction), {
    message: "Investment transaction needs a holding and action",
    path: ["investmentId"],
  })
  .refine((d) => d.kind !== "REFUND" || (d.type === "INCOME" && !!d.cardId), {
    message: "A refund must be income posted to a card",
    path: ["cardId"],
  });

export const transactionUpdateSchema = z.object({
  amount: z.number().positive().optional(),
  description: z.string().trim().min(1).max(200).optional(),
  date: z.string().optional(),
  categoryId: z.string().uuid().optional().nullable(),
  beneficiaryContactId: z.string().uuid().optional().nullable(),
  memberChargeType: z.enum(["NONE", "RECOVERABLE", "GIFT"]).optional(),
  // When present, the server diff-applies this set against existing
  // TransactionSplit rows. Omit the field to leave splits unchanged.
  splits: z.array(transactionSplitInputSchema).max(50).optional(),
  vehicleId: z.string().uuid().optional().nullable(),
  claimId: z.string().uuid().optional().nullable(),
  medicalRecordId: z.string().uuid().optional().nullable(),
  hospitalizationStage: z.enum(["PRE", "DURING", "POST"]).optional().nullable(),
  eventId: z.string().uuid().optional().nullable(),
  fuelQuantity: z.number().positive().max(10_000).optional().nullable(),
  fuelUnit: z.string().trim().min(1).max(8).optional().nullable(),
  fuelOdometer: z.number().int().nonnegative().max(99_999_999).optional().nullable(),
  goldForm: z
    .enum(["ORNAMENT", "COIN", "BAR", "BISCUIT", "JEWELLERY_MAKING"])
    .optional()
    .nullable(),
  editNote: z.string().trim().max(200).optional(),
});

export const transferCreateSchema = z
  .object({
    fromAccountId: z.string().uuid().optional().nullable(),
    fromContactId: z.string().uuid().optional().nullable(),
    toAccountId: z.string().uuid().optional().nullable(),
    toContactId: z.string().uuid().optional().nullable(),
    amount: z.number().positive(),
    date: z.string(),
    notes: z.string().trim().max(500).optional().nullable(),
    /** Marks the transfer as a recoverable outflow: creates a MemberCharge
     *  against the destination contact so the amount lands in their
     *  Outstanding stat. Only valid when sending FROM a workspace account
     *  TO a contact. */
    expectBack: z.boolean().optional().default(false),
    /** Marks an INBOUND transfer (FROM contact TO my account) as money I
     *  need to pay back later. Creates a MemberCharge with direction =
     *  USER_OWES so the contact's "I owe them" balance reflects it. */
    oweBack: z.boolean().optional().default(false),
    /**
     * Currency conversion — required when (and only when) one side is a
     * foreign-currency brokerage wallet. `amount` above stays the INR that
     * moved on the rupee side; `fx.amount` is what the wallet gained or
     * gave up in its own currency. The rate isn't sent: the route stores
     * amount / fx.amount, so the three can't disagree.
     *
     * `cgst` + `sgst` are the GST the bank charged on the conversion. They
     * are booked as one EXPENSE on the rupee account, on top of `amount`.
     */
    fx: z
      .object({
        amount: z.number().positive(),
        cgst: z.number().nonnegative().optional().default(0),
        sgst: z.number().nonnegative().optional().default(0),
      })
      .optional()
      .nullable(),
    /**
     * Card bill payments only: reward points or app cashback used to pay
     * part of the bill. `amount` stays what left the paying account; the
     * card is credited `amount + rewardAmount`.
     */
    rewardAmount: z.number().nonnegative().max(1e9).optional().nullable(),
  })
  .refine(
    (d) => !d.rewardAmount || (!!d.fromAccountId && !!d.toAccountId),
    {
      message: "Points or cashback only go with a credit card bill paid from one of your accounts",
      path: ["rewardAmount"],
    },
  )
  .refine(
    (d) => !d.expectBack || (!!d.fromAccountId && !!d.toContactId),
    {
      message: "Expect-back only applies when sending from your account to a contact",
      path: ["expectBack"],
    },
  )
  .refine(
    (d) => !d.oweBack || (!!d.fromContactId && !!d.toAccountId),
    {
      message: "Owe-back only applies when receiving from a contact to your account",
      path: ["oweBack"],
    },
  )
  .refine(
    (d) => !(d.expectBack && d.oweBack),
    {
      message: "Pick one obligation direction",
      path: ["oweBack"],
    },
  )
  .refine((d) => !!d.fromAccountId !== !!d.fromContactId, {
    message: "Pick a source account or a person — exactly one",
    path: ["fromAccountId"],
  })
  .refine((d) => !!d.toAccountId !== !!d.toContactId, {
    message: "Pick a destination account or a person — exactly one",
    path: ["toAccountId"],
  })
  // At least one side must be an account — member-to-member transfers
  // don't touch this workspace's books and aren't representable.
  .refine((d) => !!d.fromAccountId || !!d.toAccountId, {
    message: "At least one side must be an account",
    path: ["toAccountId"],
  })
  .refine(
    (d) => !d.toAccountId || !d.fromAccountId || d.fromAccountId !== d.toAccountId,
    {
      message: "Pick two different accounts",
      path: ["toAccountId"],
    },
  );

export const memberChargeSettleSchema = z.object({
  amount: z.number().positive(),
  paidAt: z.string(),
  notes: z.string().trim().max(200).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
});

export const landCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  area: z.number().positive().optional().nullable(),
  areaUnit: z.enum(["ACRES", "HECTARES", "CENTS", "SQFT", "SQM"]).optional().nullable(),
  location: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const landUpdateSchema = landCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

export const cropCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  category: z.string().trim().max(40).optional(),
  description: z.string().trim().max(500).optional(),
});

export const cropUpdateSchema = cropCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

export const cropBatchCreateSchema = z.object({
  cropId: z.string().uuid(),
  landId: z.string().uuid().optional().nullable(),
  name: z.string().trim().min(1).max(80),
  status: z.enum(["PLANNED", "ACTIVE", "HARVESTED", "CLOSED"]).optional().default("ACTIVE"),
  startDate: z.string().optional().nullable(),
  endDate: z.string().optional().nullable(),
  expectedCycleDays: z.number().int().positive().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const cropBatchUpdateSchema = cropBatchCreateSchema
  .partial()
  .omit({ cropId: true })
  .extend({
    active: z.boolean().optional(),
  });

export const livestockCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  species: z.string().trim().max(40).optional(),
  description: z.string().trim().max(500).optional(),
});

export const livestockUpdateSchema = livestockCreateSchema.partial().extend({
  active: z.boolean().optional(),
});

const productionTypeEnum = z.enum([
  "BROILER_CONTRACT",
  "BROILER_INDEPENDENT",
  "LAYER",
  "COUNTRY_CHICKEN",
  "DAIRY",
  "MEAT_GOAT",
  "MEAT_SHEEP",
  "DUAL_PURPOSE",
]);

export const livestockBatchCreateSchema = z.object({
  livestockId: z.string().uuid(),
  landId: z.string().uuid().optional().nullable(),
  name: z.string().trim().min(1).max(80),
  productionType: productionTypeEnum.optional(),
  contractId: z.string().uuid().optional().nullable(),
  startDate: z.string(),
  endDate: z.string().optional().nullable(),
  expectedCycleDays: z.number().int().positive().optional().nullable(),
  initialCount: z.number().int().min(0),
  initialAvgWeight: z.number().positive().optional().nullable(),
  targetWeight: z.number().positive().optional().nullable(),
  targetFCR: z.number().positive().max(99).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const livestockBatchUpdateSchema = livestockBatchCreateSchema
  .partial()
  .omit({ livestockId: true, initialCount: true })
  .extend({ active: z.boolean().optional() });

export const livestockEventCreateSchema = z
  .object({
    eventType: z.enum(["PURCHASE", "BIRTH", "DEATH", "SALE"]),
    date: z.string(),
    count: z.number().int().positive(),
    unitValue: z.number().nonnegative().optional().nullable(),
    avgWeightKg: z.number().positive().optional().nullable(),
    totalWeightKg: z.number().positive().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
  })
  .refine(
    (d) =>
      !["SALE", "PURCHASE"].includes(d.eventType) || d.unitValue != null,
    { message: "Sale/Purchase needs a unit value", path: ["unitValue"] }
  );

export const livestockEventUpdateSchema = z.object({
  // eventType + count drive head-count cascades; both are safely
  // editable here because the PATCH recomputes the count delta.
  eventType: z.enum(["PURCHASE", "BIRTH", "DEATH", "SALE"]).optional(),
  date: z.string().optional(),
  count: z.number().int().positive().optional(),
  // Editing money-affecting fields is forbidden when a Transaction is
  // already linked (same discipline as feed/milk/egg edits — re-pricing
  // means delete + recreate so the linked txn stays honest).
  unitValue: z.number().nonnegative().optional().nullable(),
  avgWeightKg: z.number().positive().optional().nullable(),
  totalWeightKg: z.number().positive().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const weighingLogCreateSchema = z.object({
  animalId: z.string().uuid().optional().nullable(),
  phase: z.enum(["ARRIVAL", "INTERIM", "WEEKLY", "EXIT"]),
  date: z.string(),
  sampleSize: z.number().int().positive().default(1),
  totalKg: z.number().positive(),
  notes: z.string().trim().max(500).optional().nullable(),
});
export const weighingLogUpdateSchema = weighingLogCreateSchema.partial();

export const mortalityLogCreateSchema = z.object({
  animalId: z.string().uuid().optional().nullable(),
  date: z.string(),
  count: z.number().int().positive().default(1),
  cause: z
    .enum([
      "UNKNOWN",
      "DISEASE",
      "PREDATOR",
      "INJURY",
      "HEAT",
      "COLD",
      "STAMPEDE",
      "OTHER",
    ])
    .default("UNKNOWN"),
  culled: z.boolean().default(false),
  notes: z.string().trim().max(500).optional().nullable(),
});
export const mortalityLogUpdateSchema = mortalityLogCreateSchema.partial();

export const livestockAnimalCreateSchema = z.object({
  tagNumber: z.string().trim().min(1).max(40),
  name: z.string().trim().max(80).optional().nullable(),
  sex: z.enum(["MALE", "FEMALE", "UNKNOWN"]).default("UNKNOWN"),
  dob: z.string().optional().nullable(),
  breed: z.string().trim().max(60).optional().nullable(),
  color: z.string().trim().max(40).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});
export const livestockAnimalUpdateSchema = livestockAnimalCreateSchema
  .partial()
  .extend({ active: z.boolean().optional() });
/**
 * Adding an animal says how it joined the batch: one of the head already
 * counted (just tagging it), or new — born here or bought — which records
 * the birth / purchase and raises the head count.
 */
export const livestockAnimalAddSchema = livestockAnimalCreateSchema.extend({
  joined: z.enum(["COUNTED", "BIRTH", "PURCHASE"]).default("COUNTED"),
  joinedOn: z.string().optional().nullable(),
  price: z.number().nonnegative().max(1e9).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
});

// Json shape for the contract bonus / penalty tables. Kept as a Zod
// object so the API rejects garbage Json before it hits the database.
const fcrBonusBandSchema = z.object({
  maxFcr: z.number().positive(),
  bonusPerKg: z.number(),
});
const mortalityPenaltyBandSchema = z.object({
  overByPct: z.number().nonnegative(),
  deductPerKg: z.number().nonnegative(),
});

export const livestockContractCreateSchema = z.object({
  contactId: z.string().uuid().optional().nullable(),
  integratorName: z.string().trim().min(1).max(120),
  contractRef: z.string().trim().max(80).optional().nullable(),
  agreedRatePerKg: z.number().positive(),
  fcrBonusBands: z.array(fcrBonusBandSchema).optional().nullable(),
  mortalityCap: z.number().min(0).max(100).optional().nullable(),
  mortalityPenalty: z.array(mortalityPenaltyBandSchema).optional().nullable(),
  suppliesProvided: z.array(z.string().trim().max(40)).optional().default([]),
  notes: z.string().trim().max(500).optional().nullable(),
  startedOn: z.string(),
  endedOn: z.string().optional().nullable(),
});
export const livestockContractUpdateSchema = livestockContractCreateSchema
  .partial()
  .extend({ endedOn: z.string().optional().nullable() });

// `sessions` is a free-form Json bag (e.g. { MORNING: 12.5, EVENING: 11 })
// so a 2-session farm and a 3-session farm share the same shape. We
// only validate that values are non-negative numbers.
const milkSessionsSchema = z
  .record(z.string().min(1).max(20), z.number().nonnegative())
  .optional();

export const milkLogCreateSchema = z
  .object({
    animalId: z.string().uuid().optional().nullable(),
    date: z.string(),
    totalLitres: z.number().positive(),
    sessions: milkSessionsSchema,
    fatPct: z.number().min(0).max(20).optional().nullable(),
    snfPct: z.number().min(0).max(20).optional().nullable(),
    soldLitres: z.number().nonnegative().optional().nullable(),
    ratePerLitre: z.number().nonnegative().optional().nullable(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine(
    (d) => (d.soldLitres ?? 0) <= d.totalLitres,
    {
      message: "Sold litres can't exceed total milked",
      path: ["soldLitres"],
    },
  )
  .refine(
    (d) => {
      // If sale info is provided, it must be complete enough to create
      // an INCOME Transaction. Either both soldLitres + ratePerLitre or
      // neither.
      const hasSold = (d.soldLitres ?? 0) > 0;
      const hasRate = (d.ratePerLitre ?? 0) > 0;
      return hasSold === hasRate;
    },
    {
      message: "Pair sold litres with a rate — or leave both empty",
      path: ["ratePerLitre"],
    },
  );

export const milkLogUpdateSchema = z
  .object({
    animalId: z.string().uuid().optional().nullable(),
    date: z.string().optional(),
    totalLitres: z.number().positive().optional(),
    sessions: milkSessionsSchema,
    fatPct: z.number().min(0).max(20).optional().nullable(),
    snfPct: z.number().min(0).max(20).optional().nullable(),
    soldLitres: z.number().nonnegative().optional().nullable(),
    ratePerLitre: z.number().nonnegative().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  });

// `grades` is a free-form Json bag (e.g. { SMALL: 12, MEDIUM: 80, ... })
// so the grade taxonomy can evolve without a schema bump.
const eggGradesSchema = z
  .record(z.string().min(1).max(20), z.number().int().nonnegative())
  .optional();

export const eggLogCreateSchema = z
  .object({
    date: z.string(),
    collected: z.number().int().positive(),
    grades: eggGradesSchema,
    broken: z.number().int().nonnegative().optional().nullable(),
    sold: z.number().int().nonnegative().optional().nullable(),
    salePricePerEgg: z.number().nonnegative().optional().nullable(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine(
    (d) => (d.sold ?? 0) + (d.broken ?? 0) <= d.collected,
    {
      message: "Sold + broken can't exceed collected",
      path: ["sold"],
    },
  )
  .refine(
    (d) => {
      const hasSold = (d.sold ?? 0) > 0;
      const hasPrice = (d.salePricePerEgg ?? 0) > 0;
      return hasSold === hasPrice;
    },
    {
      message: "Pair sold count with a per-egg price — or leave both empty",
      path: ["salePricePerEgg"],
    },
  );

export const eggLogUpdateSchema = z.object({
  date: z.string().optional(),
  collected: z.number().int().positive().optional(),
  grades: eggGradesSchema,
  broken: z.number().int().nonnegative().optional().nullable(),
  sold: z.number().int().nonnegative().optional().nullable(),
  salePricePerEgg: z.number().nonnegative().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

// Lift event for broiler-contract batches. The integrator picks up
// the live birds and pays per kg; analytics computes the payout.
export const liftEventSchema = z.object({
  date: z.string(),
  count: z.number().int().positive(),
  totalWeightKg: z.number().positive(),
  // Where the integrator deposited the growing-charge cheque.
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  // When true, the endpoint flips the batch to active=false and stamps
  // endDate. Default true (lifting normally closes the cycle).
  closeBatch: z.boolean().default(true),
});

export const healthLogCreateSchema = z.object({
  animalId: z.string().uuid().optional().nullable(),
  date: z.string(),
  condition: z.string().trim().min(1).max(120),
  treatment: z.string().trim().max(500).optional().nullable(),
  cost: z.number().nonnegative().optional().nullable(),
  resolved: z.boolean().default(false),
  resolvedAt: z.string().optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});
// Bulk-import historical batches. Each row creates one LivestockBatch
// under a Livestock parent (matched by name; auto-created if missing
// and the caller passes `createMissingLivestock=true`). Capped at 500
// rows per call to keep the $transaction reasonable.
const importBatchRowSchema = z.object({
  livestockName: z.string().trim().min(1).max(80),
  batchName: z.string().trim().min(1).max(80),
  productionType: productionTypeEnum.optional(),
  startDate: z.string(),
  endDate: z.string().optional().nullable(),
  expectedCycleDays: z.number().int().positive().optional().nullable(),
  initialCount: z.number().int().min(0),
  currentCount: z.number().int().min(0).optional(),
  initialAvgWeight: z.number().positive().optional().nullable(),
  targetWeight: z.number().positive().optional().nullable(),
  targetFCR: z.number().positive().max(99).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  active: z.boolean().optional(),
});
export const livestockBatchImportSchema = z.object({
  rows: z.array(importBatchRowSchema).min(1).max(500),
  createMissingLivestock: z.boolean().default(true),
});

// Bulk-import feed / weighings / mortality. All three reference a
// LivestockBatch by name (workspace-scoped) so the user can paste a
// CSV exported from a paper logbook. Rejects the whole batch on a
// single bad row.
const feedImportRowSchema = z.object({
  batchName: z.string().trim().min(1).max(80),
  date: z.string(),
  amount: z.number().positive(),
  quantity: z.number().positive().optional().nullable(),
  unit: z.string().trim().max(20).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});
const weighingImportRowSchema = z.object({
  batchName: z.string().trim().min(1).max(80),
  date: z.string(),
  phase: z.enum(["ARRIVAL", "INTERIM", "WEEKLY", "EXIT"]).default("INTERIM"),
  sampleSize: z.number().int().positive().default(1),
  totalKg: z.number().positive(),
  notes: z.string().trim().max(500).optional().nullable(),
});
const mortalityImportRowSchema = z.object({
  batchName: z.string().trim().min(1).max(80),
  date: z.string(),
  count: z.number().int().positive().default(1),
  cause: z
    .enum([
      "UNKNOWN",
      "DISEASE",
      "PREDATOR",
      "INJURY",
      "HEAT",
      "COLD",
      "STAMPEDE",
      "OTHER",
    ])
    .default("UNKNOWN"),
  culled: z.boolean().optional().default(false),
  notes: z.string().trim().max(500).optional().nullable(),
});
export const livestockLogsImportSchema = z.object({
  entity: z.enum(["feed", "weighings", "mortality"]),
  rows: z
    .array(
      z.union([
        feedImportRowSchema,
        weighingImportRowSchema,
        mortalityImportRowSchema,
      ]),
    )
    .min(1)
    .max(1000),
});

export const healthLogUpdateSchema = z.object({
  animalId: z.string().uuid().optional().nullable(),
  date: z.string().optional(),
  condition: z.string().trim().min(1).max(120).optional(),
  treatment: z.string().trim().max(500).optional().nullable(),
  cost: z.number().nonnegative().optional().nullable(),
  resolved: z.boolean().optional(),
  resolvedAt: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const feedLogCreateSchema = z.object({
  date: z.string(),
  amount: z.number().positive(),
  quantity: z.number().positive().optional().nullable(),
  unit: z.string().trim().max(20).optional(),
  notes: z.string().trim().max(500).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
});
export const feedLogUpdateSchema = z.object({
  date: z.string().optional(),
  // Editing `amount` is forbidden when a Transaction is linked — the
  // linked txn carries the cashflow figure. Quantity / unit / notes
  // are safe to update.
  quantity: z.number().positive().optional().nullable(),
  unit: z.string().trim().max(20).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const vaccinationLogCreateSchema = z.object({
  vaccine: z.string().trim().min(1).max(80),
  date: z.string(),
  nextDueDate: z.string().optional().nullable(),
  cost: z.number().nonnegative().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
});
export const vaccinationLogUpdateSchema = z.object({
  vaccine: z.string().trim().min(1).max(80).optional(),
  date: z.string().optional(),
  nextDueDate: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const workerCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  phone: z.string().trim().max(20).optional(),
  dailyRate: z.number().nonnegative().optional().nullable(),
  settlementCadence: z
    .enum(["AS_NEEDED", "WEEKLY", "MONTHLY", "CUSTOM"])
    .optional()
    .default("AS_NEEDED"),
  customCadenceDays: z.number().int().positive().optional().nullable(),
});

export const workerUpdateSchema = workerCreateSchema.partial().extend({
  active: z.boolean().optional(),
  archivedAt: z.string().optional().nullable(),
});

export const attendanceUpsertSchema = z.object({
  workerId: z.string().uuid(),
  date: z.string(),
  present: z.boolean(),
  dailyRateOverride: z.number().nonnegative().optional().nullable(),
  quantity: z.number().nonnegative().optional().nullable(),
  rate: z.number().nonnegative().optional().nullable(),
  cropBatchId: z.string().uuid().optional().nullable(),
  livestockBatchId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

// Bulk: many workers, one date. The bulk-attendance modal sends one of
// these per selected date so each (worker × date) cell is one upsert.
export const attendanceBatchSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cropBatchId: z.string().uuid().optional().nullable(),
  livestockBatchId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  entries: z
    .array(
      z.object({
        workerId: z.string().uuid(),
        present: z.boolean().default(true),
        dailyRateOverride: z.number().nonnegative().optional().nullable(),
      })
    )
    .min(1),
});

export const wagePaymentCreateSchema = z.object({
  workerId: z.string().uuid(),
  amount: z.number().positive(),
  paidAt: z.string(),
  isBonus: z.boolean().optional().default(false),
  isAdvance: z.boolean().optional().default(false),
  notes: z.string().trim().max(500).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
});

export const advanceRepaymentCreateSchema = z
  .object({
    workerId: z.string().uuid(),
    amount: z.number().positive().multipleOf(0.01).max(10_000_000),
    receivedAt: z.string(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
  })
  .refine((d) => !!d.accountId || !!d.cardId, {
    message: "Pick an account or a card to receive into",
    path: ["accountId"],
  })
  .refine((d) => new Date(d.receivedAt) <= new Date(Date.now() + 24 * 60 * 60 * 1000), {
    message: "Date cannot be in the future",
    path: ["receivedAt"],
  });

export const advanceRepaymentReverseSchema = z.object({
  reason: z.string().trim().min(3).max(200),
});

export const wageSettlementSettleSchema = z.object({
  paymentAccountId: z.string().uuid().optional().nullable(),
  paymentCardId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(200).optional().nullable(),
});

const loanSourceEnum = z.enum(["BANK", "HAND_FORMAL", "CARD_EMI"]);
const loanKindEnum = z.enum([
  "PERSONAL",
  "HOME",
  "CAR",
  "GOLD",
  "BUSINESS",
  "EDUCATION",
  "CREDIT_CARD_LOAN",
  "OTHER",
]);
const loanFrequencyEnum = z.enum([
  "MONTHLY",
  "QUARTERLY",
  "HALF_YEARLY",
  "YEARLY",
]);
const loanDirectionEnum = z.enum(["BORROWED", "LENT"]);
const loanRepaymentModeEnum = z.enum(["EMI", "AD_HOC", "EQUAL_PRINCIPAL"]);
const loanInterestCadenceEnum = z.enum([
  "MONTHLY",
  "BIMONTHLY",
  "QUARTERLY",
  "HALF_YEARLY",
  "YEARLY",
  "AT_MATURITY",
]);

export const goldLoanItemSchema = z.object({
  name: z.string().trim().min(1).max(80),
  quantity: z.number().int().positive().default(1),
  weightGrams: z.number().positive(),
  purity: z.number().int().min(1).max(24).optional().nullable(),
  notes: z.string().trim().max(200).optional().nullable(),
});

const loanFieldsSchema = z.object({
  kind: loanKindEnum.optional().default("PERSONAL"),
  source: loanSourceEnum,
  direction: loanDirectionEnum.optional().default("BORROWED"),
  repaymentMode: loanRepaymentModeEnum.optional().default("EMI"),
  lender: z.string().trim().min(1).max(120),
  lenderContactId: z.string().uuid().optional().nullable(),
  borrower: z.string().trim().max(120).optional().nullable(),
  borrowerContactId: z.string().uuid().optional().nullable(),
  memberContactId: z.string().uuid().optional().nullable(),
  principal: z.number().positive(),
  outstanding: z.number().nonnegative().optional(),
  interestRate: z.number().nonnegative().optional().nullable(),
  gstOnInterest: z.number().nonnegative().optional().nullable(),
  emiAmount: z.number().positive().optional().nullable(),
  // EQUAL_PRINCIPAL loans: the principal every instalment repays. The routes
  // fall back to principal ÷ tenure when it is left out, and drop it on every
  // other kind of loan.
  principalInstalment: z.number().positive().optional().nullable(),
  tenure: z.number().int().positive().optional().nullable(),
  frequency: loanFrequencyEnum.optional().default("MONTHLY"),
  interestCadence: loanInterestCadenceEnum.optional().nullable(),
  charges: z.number().nonnegative().optional().nullable(),
  chargeBreakdown: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        amount: z.number().nonnegative(),
      })
    )
    .optional()
    .nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  loanAccountNumber: z.string().trim().max(40).optional().nullable(),
  loanStatementDate: z.number().int().min(1).max(31).optional().nullable(),
  loanGracePeriod: z.number().int().min(0).max(60).optional().nullable(),
  isExisting: z.boolean().optional().default(false),
  startedAt: z.string(),
  maturityAt: z.string().optional().nullable(),
  nextDueDate: z.string().optional().nullable(),
  // First instalment date of a loan whose EMIs begin later than one cycle
  // after the start (a moratorium). The routes check it against the start
  // date and drop it on ad-hoc and card-statement loans.
  firstDueDate: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  goldItems: z.array(goldLoanItemSchema).optional(),
});

export const loanCreateSchema = loanFieldsSchema
  .refine((d) => d.source !== "CARD_EMI" || !!d.cardId, {
    message: "Card EMI needs a card",
    path: ["cardId"],
  })
  .refine(
    (d) =>
      d.source !== "HAND_FORMAL" ||
      d.direction === "LENT" ||
      !!d.lenderContactId,
    {
      message: "Pick the contact you borrowed from",
      path: ["lenderContactId"],
    },
  )
  // CREDIT_CARD_LOAN needs *either* a linked card (whose account provides
  // the billing cycle) *or* an explicit per-loan loanStatementDate (covers
  // standalone HDFC Jumbo-style loans where there's no parent card to pick).
  .refine(
    (d) =>
      d.kind !== "CREDIT_CARD_LOAN" || !!d.cardId || d.loanStatementDate != null,
    {
      message:
        "Credit card loan needs either a linked card or a statement-day override",
      path: ["cardId"],
    },
  )
  // ── Direction ─────────────────────────────────────────────────────────
  // Bank and card-EMI loans are borrowed by construction, and the whole lent
  // flow (ad-hoc receipts, no EMI) has no meaning there.
  .refine((d) => d.direction !== "LENT" || d.source === "HAND_FORMAL", {
    message: "Only hand loans can be money you lent out",
    path: ["direction"],
  })
  .refine((d) => d.direction !== "LENT" || !!d.borrowerContactId, {
    message: "Pick the contact you lent to",
    path: ["borrowerContactId"],
  })
  // On a lent loan the lender is you. A stray lenderContactId would put the
  // loan on the wrong side of that contact's ledger.
  .refine((d) => d.direction !== "LENT" || !d.lenderContactId, {
    message: "Lender contact only applies to money you borrowed",
    path: ["lenderContactId"],
  })
  .refine((d) => d.direction !== "BORROWED" || !d.borrowerContactId, {
    message: "Borrower contact only applies to money you lent",
    path: ["borrowerContactId"],
  })
  .refine((d) => d.direction !== "LENT" || d.repaymentMode === "AD_HOC", {
    message: "Money you lend is settled ad-hoc, not on a fixed EMI",
    path: ["repaymentMode"],
  })
  // ── Ad-hoc mode ───────────────────────────────────────────────────────
  // Hand loans settle as you go, and so do bank bullet products — a gold loan
  // or an overdraft accrues interest on the daily balance and lets you repay
  // principal whenever, with no instalment schedule at all. CARD_EMI is
  // excluded because a card EMI plan IS an instalment schedule by definition.
  .refine(
    (d) =>
      d.repaymentMode !== "AD_HOC" ||
      d.source === "HAND_FORMAL" ||
      d.source === "BANK",
    {
      message: "Card EMI plans are repaid as fixed instalments",
      path: ["repaymentMode"],
    },
  )
  .refine((d) => d.repaymentMode !== "AD_HOC" || d.emiAmount == null, {
    message: "Ad-hoc loans have no fixed EMI",
    path: ["emiAmount"],
  })
  // ── Equal principal ───────────────────────────────────────────────────
  // A term-loan shape: a fixed slice of principal per instalment on the
  // loan's own calendar. A card plan bills a fixed instalment on the card's
  // statement cycle, so neither card form takes it.
  .refine(
    (d) =>
      d.repaymentMode !== "EQUAL_PRINCIPAL" ||
      (d.source !== "CARD_EMI" && d.kind !== "CREDIT_CARD_LOAN"),
    {
      message: "Card EMI plans are repaid as fixed instalments",
      path: ["repaymentMode"],
    },
  )
  .refine(
    (d) =>
      d.repaymentMode !== "EQUAL_PRINCIPAL" ||
      d.principalInstalment != null ||
      d.tenure != null,
    {
      message: "Enter the principal repaid each instalment, or the tenure",
      path: ["principalInstalment"],
    },
  )
  .refine(
    (d) =>
      d.repaymentMode !== "AD_HOC" ||
      d.source === "BANK" ||
      d.gstOnInterest == null,
    {
      message: "GST on interest doesn't apply to private lending",
      path: ["gstOnInterest"],
    },
  )
  // Upfront charges stay a bank construct — but a bank bullet loan is still a
  // bank loan, and gold loans do carry processing and valuation fees.
  .refine(
    (d) =>
      d.repaymentMode !== "AD_HOC" ||
      d.source === "BANK" ||
      !d.chargeBreakdown?.length,
    {
      message: "Upfront charges are a bank construct",
      path: ["chargeBreakdown"],
    },
  )
  .refine((d) => d.repaymentMode === "AD_HOC" || d.interestCadence == null, {
    message: "Interest cadence only applies to loans settled as you go",
    path: ["interestCadence"],
  })
  // A cadence is what drives the next-settlement date. Interest-free hand
  // loans stay valid without one — they simply never come up as due.
  .refine(
    (d) =>
      d.repaymentMode !== "AD_HOC" ||
      !d.interestRate ||
      d.interestCadence != null,
    {
      message: "Pick how often interest is settled",
      path: ["interestCadence"],
    },
  )
  .refine(
    (d) =>
      d.interestCadence !== "AT_MATURITY" ||
      d.tenure != null ||
      d.maturityAt != null,
    {
      message: "End-of-tenure interest needs a term or a maturity date",
      path: ["tenure"],
    },
  );

export const loanUpdateSchema = loanFieldsSchema.partial().extend({
  active: z.boolean().optional(),
});

export const loanPaymentSchema = z
  .object({
    // Optional client-minted UUID for the resulting Transaction. Used by
    // the instant-upload flow so the dialog's draft attachments link
    // without a follow-up round trip.
    clientId: z.string().uuid().optional().nullable(),
    amount: z.number().positive(),
    paidAt: z.string(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    // Someone else paid this instalment for the workspace owner. Same
    // contract as `transactionSchema`: no account or card moves, the row
    // carries `paidByContactId`, and RECOVERABLE raises a USER_OWES
    // MemberCharge so the contact's page shows what the owner owes back.
    // GIFT records who paid with no obligation.
    paidByContactId: z.string().uuid().optional().nullable(),
    memberChargeType: z.enum(["RECOVERABLE", "GIFT"]).optional().nullable(),
    principalPortion: z.number().nonnegative().optional().nullable(),
    interestPortion: z.number().nonnegative().optional().nullable(),
    gstPortion: z.number().nonnegative().optional().nullable(),
    // A payment on top of the schedule (a part-prepayment): it reduces the
    // balance but the instalment that is due stays due, whatever the amount
    // and whenever in the cycle it lands.
    extraPayment: z.boolean().optional(),
    notes: z.string().trim().max(200).optional().nullable(),
  })
  // A manual override that adds up to more than was actually paid would be
  // stored as-is and silently over-reduce the outstanding. Only fires when the
  // client sends an explicit split — the auto-split path sends nulls — so this
  // is behaviour-preserving for every existing caller.
  .refine(
    (d) =>
      (d.principalPortion ?? 0) + (d.interestPortion ?? 0) + (d.gstPortion ?? 0) <=
      d.amount + 0.01,
    {
      message: "Principal + interest + GST cannot exceed the amount paid",
      path: ["principalPortion"],
    },
  )
  // A contact-paid instalment moved none of the owner's money, so it can't
  // also name an account or card to debit.
  .refine((d) => !d.paidByContactId || (!d.accountId && !d.cardId), {
    message: "Pick either an account/card or a contact, not both",
    path: ["paidByContactId"],
  });

/**
 * An ad-hoc settlement on a hand loan: interest (whatever actually changed
 * hands as of that date) and/or a partial principal reduction. Works in both
 * directions — on a lent loan the money comes in, on a borrowed one it goes
 * out — and the route derives the sign from `Loan.direction`.
 *
 * Deliberately no "mode" field: an interest-only entry is simply one with no
 * principalAmount, so the principal can never move by accident.
 */
export const loanSettleSchema = z
  .object({
    // Optional client-minted UUID for the resulting Transaction, so the
    // instant-upload flow can attach receipts without a second round trip.
    // Mirrors loanPaymentSchema.clientId.
    clientId: z.string().uuid().optional().nullable(),
    interestAmount: z.number().nonnegative().optional().nullable(),
    principalAmount: z.number().nonnegative().optional().nullable(),
    paidAt: z.string(),
    periodFrom: z.string().optional().nullable(),
    periodTo: z.string().optional().nullable(),
    // Optional: cash-in-hand settlement is the norm on hand loans. With no
    // account the ledger entry is still written but no Transaction posts, so
    // no account balance moves.
    accountId: z.string().uuid().optional().nullable(),
    // A contact paid this settlement for the owner (BORROWED loans only — the
    // route rejects it on a lent loan, where nothing is paid on the owner's
    // behalf). Posts an account-less Transaction so the contact's page can
    // show it, and RECOVERABLE raises a USER_OWES MemberCharge for the
    // repayment. Mirrors loanPaymentSchema.
    paidByContactId: z.string().uuid().optional().nullable(),
    memberChargeType: z.enum(["RECOVERABLE", "GIFT"]).optional().nullable(),
    // The principal can hit zero while interest is still owed, so closing is
    // an explicit user choice and never inferred from outstanding === 0.
    closeLoan: z.boolean().optional().default(false),
    notes: z.string().trim().max(200).optional().nullable(),
  })
  .refine((d) => (d.interestAmount ?? 0) + (d.principalAmount ?? 0) > 0, {
    message: "Enter an interest amount, a principal amount, or both",
    path: ["interestAmount"],
  })
  .refine((d) => !d.periodFrom || !d.periodTo || d.periodFrom <= d.periodTo, {
    message: "Period end must be on or after the period start",
    path: ["periodTo"],
  })
  .refine((d) => !d.paidByContactId || !d.accountId, {
    message: "Pick either an account or a contact, not both",
    path: ["paidByContactId"],
  });

/** Writing off unrecovered principal on a lent hand loan. */
export const loanWriteOffSchema = z.object({
  writtenOffAt: z.string(),
  notes: z.string().trim().max(200).optional().nullable(),
});

const leaseFieldsSchema = z.object({
  direction: z.enum(["LEASED_OUT", "LEASED_IN"]),
  lessorContactId: z.string().uuid().optional().nullable(),
  lessorName: z.string().trim().max(120).optional().nullable(),
  lesseeContactId: z.string().uuid().optional().nullable(),
  lesseeName: z.string().trim().max(120).optional().nullable(),
  assetType: z.enum(["CROP_BATCH", "LIVESTOCK_BATCH"]),
  cropBatchId: z.string().uuid().optional().nullable(),
  livestockBatchId: z.string().uuid().optional().nullable(),
  amount: z.number().positive(),
  frequency: z.enum(["ONE_TIME", "YEARLY", "CUSTOM_MONTHS"]),
  customMonths: z.number().int().positive().optional().nullable(),
  startDate: z.string(),
  endDate: z.string(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const leaseCreateSchema = leaseFieldsSchema
  .refine(
    (d) =>
      (d.assetType === "CROP_BATCH" && !!d.cropBatchId) ||
      (d.assetType === "LIVESTOCK_BATCH" && !!d.livestockBatchId),
    { message: "Asset must match the chosen type", path: ["cropBatchId"] }
  )
  .refine(
    (d) => d.frequency !== "CUSTOM_MONTHS" || !!d.customMonths,
    { message: "Custom months required", path: ["customMonths"] }
  )
  .refine((d) => new Date(d.endDate) >= new Date(d.startDate), {
    message: "End date must be after start",
    path: ["endDate"],
  });

export const leaseUpdateSchema = leaseFieldsSchema.partial().extend({
  active: z.boolean().optional(),
});

export const leasePaymentConfirmSchema = z.object({
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  date: z.string().optional(),
  amount: z.number().positive().optional(),
  notes: z.string().trim().max(200).optional().nullable(),
});

const investmentKindEnum = z.enum([
  "STOCK",
  "FD",
  "RD",
  "MUTUAL_FUND",
  "SIP",
  "INSURANCE",
  "GOLD",
  "OTHER",
]);
const premiumFreqEnum = z.enum([
  "MONTHLY",
  "QUARTERLY",
  "HALF_YEARLY",
  "YEARLY",
  "EVERY_2_YEARS",
  "EVERY_3_YEARS",
  "EVERY_5_YEARS",
  "ONE_TIME",
]);

const investmentCreateBase = z.object({
  kind: investmentKindEnum,
  name: z.string().trim().min(1).max(120),
  institution: z.string().trim().max(120).optional().nullable(),
  amount: z.number().positive(),
  currentValue: z.number().nonnegative().optional().nullable(),
  interestRate: z.number().nonnegative().optional().nullable(),
  /** FD / RD: how often the bank compounds. Quarterly when left out. */
  compoundingFrequency: z
    .enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "YEARLY"])
    .optional()
    .nullable(),
  startedAt: z.string(),
  maturityAt: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  symbol: z.string().trim().max(40).optional().nullable(),
  quantity: z.number().nonnegative().optional().nullable(),
  purchasePrice: z.number().nonnegative().optional().nullable(),
  purchaseExchangeRate: z.number().positive().optional().nullable(),
  exchange: z.string().trim().max(20).optional().nullable(),
  currency: z.enum(["INR", "USD"]).optional().nullable(),
  dividends: z.number().nonnegative().optional().nullable(),
  policyNumber: z.string().trim().max(80).optional().nullable(),
  policyType: z
    .enum([
      "LIFE",
      "HEALTH",
      "VEHICLE",
      "HOME",
      "TRAVEL",
      "TERM",
      "ULIP",
      "ENDOWMENT",
      "OTHER",
    ])
    .optional()
    .nullable(),
  premiumAmount: z.number().positive().optional().nullable(),
  premiumFrequency: premiumFreqEnum.optional().nullable(),
  sumAssured: z.number().positive().optional().nullable(),
  nextDueDate: z.string().optional().nullable(),
  nominee: z.string().trim().max(120).optional().nullable(),
  /** Kind-specific structured extras (e.g. for GOLD: type, purity, wastage, making, gst). */
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  /** Link a VEHICLE-type insurance policy to a Vehicle row. */
  vehicleId: z.string().uuid().optional().nullable(),
  /**
   * For GOLD investments only: form of the gold being bought. Stamped on
   * the BUY transaction(s) so reports can separate investment-grade gold
   * (COIN / BAR / BISCUIT) from ornaments routed through Expense.
   */
  goldForm: z.enum(["COIN", "BAR", "BISCUIT"]).optional().nullable(),
  // Life-insurance corporate fields. All optional — only meaningful when
  // policyType is LIFE / TERM / ULIP / ENDOWMENT.
  policyTermYears: z.number().int().positive().max(120).optional().nullable(),
  premiumPayingTermYears: z.number().int().positive().max(120).optional().nullable(),
  maturityValue: z.number().nonnegative().optional().nullable(),
  bonusAccrued: z.number().nonnegative().optional().nullable(),
  bonusLastRevisedAt: z.string().optional().nullable(),
  ridersJson: z
    .object({
      list: z.array(
        z.object({
          name: z.string().trim().min(1).max(80),
          sumAssured: z.number().nonnegative().optional().nullable(),
          notes: z.string().trim().max(200).optional().nullable(),
        }),
      ),
    })
    .optional()
    .nullable(),
  accountId: z.string().uuid().optional().nullable(),
  /**
   * The brokerage (an Account of kind BROKERAGE) this holding sits in —
   * STOCK / MUTUAL_FUND / SIP only. When set on create, the seed BUY is
   * paid from that brokerage's wallet regardless of `accountId`. On PATCH,
   * `null` unlinks; omit to leave the link alone.
   */
  brokerageAccountId: z.string().uuid().optional().nullable(),
  /**
   * Optional split-payment list. When present, replaces `accountId` — a BUY
   * transaction is created per split (e.g. ₹5L gold paid via 2 cards + 1
   * bank). Each split must reference exactly one of accountId/cardId, and
   * the split amounts must sum to `amount` (within ₹0.01 of rounding).
   */
  splits: z
    .array(
      z
        .object({
          accountId: z.string().uuid().optional().nullable(),
          cardId: z.string().uuid().optional().nullable(),
          amount: z.number().positive(),
        })
        .refine((s) => !!s.accountId !== !!s.cardId, {
          message: "Each split needs exactly one of accountId or cardId",
        }),
    )
    .min(1)
    .optional(),
  isExisting: z.boolean().optional().default(false),
  /** Pre-minted txn id from the instant-upload flow. Used as the seed
   *  BUY transaction's id when there's a single account-based payment
   *  (no splits) so receipts that were uploaded under this UUID link
   *  to the saved row without a follow-up round trip. */
  clientId: z.string().uuid().optional().nullable(),
  /**
   * Client-minted id for the INVESTMENT row itself (distinct from
   * `clientId`, which the seed BUY transaction adopts). Gives a
   * split-tender purchase a stable anchor for INVESTMENT_DOCUMENT
   * uploads — N transactions, but exactly one holding to attach to.
   */
  investmentClientId: z.string().uuid().optional().nullable(),
});

export const investmentCreateSchema = investmentCreateBase.refine(
  (d) => {
    if (!d.splits) return true;
    const sum = d.splits.reduce((a, s) => a + s.amount, 0);
    return Math.abs(sum - d.amount) <= 0.01;
  },
  { message: "Split amounts must add up to the total", path: ["splits"] },
);

export const investmentUpdateSchema = investmentCreateBase.partial().extend({
  active: z.boolean().optional(),
});

export const investmentTradeSchema = z.object({
  amount: z.number().positive(),
  quantity: z.number().positive().optional().nullable(),
  pricePerUnit: z.number().positive().optional().nullable(),
  date: z.string(),
  accountId: z.string().uuid(),
  notes: z.string().trim().max(200).optional().nullable(),
});

/* ------------------ Gold ornaments, bills & disposals ------------------ */

const chargeModeEnum = z.enum(["PERCENT", "RUPEE"]);

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Rupees for a validation message — no dependency on the UI formatter. */
const inr = (n: number) =>
  `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Same shape as GoldStone in components/investments/gold-breakdown.tsx and
 * as the legacy Investment.metadata.stones — so the backfill is a copy and
 * <GoldBreakdown> renders stored rows unchanged.
 */
const goldStoneSchema = z.object({
  kind: z.string().trim().max(40).optional().nullable(),
  weight: z.number().nonnegative().max(10_000).default(0),
  carats: z.number().nonnegative().max(100_000).optional().nullable(),
  ratePerCt: z.number().nonnegative().max(10_000_000).optional().nullable(),
  charge: z.number().nonnegative().max(100_000_000).default(0),
});

const goldOrnamentInputSchema = z
  .object({
    /** Present on PATCH for rows that already exist; absent means create. */
    id: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(120),
    itemType: z.string().trim().max(40).optional().nullable(),
    quantity: z.number().int().positive().max(999).default(1),
    purity: z.enum(["24K", "22K", "18K", "14K", "OTHER"]).optional().nullable(),
    grossWeightGrams: z.number().nonnegative().max(100_000),
    ratePerGram: z.number().nonnegative().max(1_000_000).default(0),
    stones: z.array(goldStoneSchema).max(20).default([]),
    wastageInput: z.string().trim().max(20).optional().nullable(),
    wastageMode: chargeModeEnum.default("PERCENT"),
    makingInput: z.string().trim().max(20).optional().nullable(),
    makingMode: chargeModeEnum.default("PERCENT"),
    cgstInput: z.string().trim().max(20).optional().nullable(),
    cgstMode: chargeModeEnum.default("PERCENT"),
    sgstInput: z.string().trim().max(20).optional().nullable(),
    sgstMode: chargeModeEnum.default("PERCENT"),
    roundOff: z.number().min(-10_000).max(10_000).default(0),
    /**
     * The client's figure. The server recomputes it with
     * computeOrnamentLine() and 400s on a mismatch over ₹0.01 — never
     * trust client arithmetic, and never silently disagree with the bill.
     */
    lineTotal: z.number().nonnegative().max(100_000_000),
    /** Who wears it. The piece stays the workspace's asset. */
    assignedContactId: z.string().uuid().optional().nullable(),
    /** Bought for them: becomes THEIR asset plus an OWED_TO_USER charge. */
    boughtForContactId: z.string().uuid().optional().nullable(),
    /** Market value on the acquisition date — lets a gift report a gain. */
    declaredValue: z
      .number()
      .nonnegative()
      .max(100_000_000)
      .optional()
      .nullable(),
    /** Cost basis for OPENING_STOCK only; ignored for every other kind. */
    openingCostBasis: z
      .number()
      .nonnegative()
      .max(100_000_000)
      .optional()
      .nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine(
    (o) =>
      (o.stones ?? []).reduce((a, s) => a + s.weight, 0) <=
      o.grossWeightGrams + 0.001,
    { message: "Stone weight can't exceed the gross weight", path: ["stones"] },
  )
  .refine((o) => !o.boughtForContactId || !o.assignedContactId, {
    message:
      "An ornament bought for a contact is already theirs — leave 'assigned to' empty",
    path: ["assignedContactId"],
  });

/** Derived, not hand-written, so the service layer can't drift from it. */
export type GoldOrnamentInput = z.infer<typeof goldOrnamentInputSchema>;

/**
 * Old gold handed over as part-payment for this bill.
 *
 * `ornamentId` set  → a piece from your own holdings; it gets disposed of
 *                     at `creditAmount` and realises a gain against the
 *                     cost basis it already carries.
 * `ornamentId` null → untracked old gold (heirloom scrap). `assumedCostBasis`
 *                     is whatever it originally cost, if known; left at 0 the
 *                     whole credit reads as gain, which is truthful about
 *                     money never spent — the same rule gifts follow.
 */
const goldExchangeItemSchema = z
  .object({
    ornamentId: z.string().uuid().optional().nullable(),
    name: z.string().trim().min(1).max(120),
    grossWeightGrams: z.number().nonnegative().max(100_000),
    purity: z.enum(["24K", "22K", "18K", "14K", "OTHER"]).optional().nullable(),
    ratePerGram: z.number().nonnegative().max(1_000_000).default(0),
    /** Melting loss the jeweller knocked off. Informational. */
    deductionPercent: z.number().min(0).max(100).optional().nullable(),
    /** What the bill actually credited. Authoritative. */
    creditAmount: z.number().positive().max(100_000_000),
    assumedCostBasis: z
      .number()
      .nonnegative()
      .max(100_000_000)
      .optional()
      .nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine((e) => !e.ornamentId || !e.assumedCostBasis, {
    message:
      "A tracked ornament already carries its own cost basis — leave that blank",
    path: ["assumedCostBasis"],
  });

export type GoldExchangeInput = z.infer<typeof goldExchangeItemSchema>;

const goldTenderSplitSchema = z
  .object({
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    /**
     * A contact settled this slice of the bill for us. No account or card
     * balance moves; whether we owe it back is `repay`.
     */
    contactId: z.string().uuid().optional().nullable(),
    /**
     * Only meaningful with `contactId`. True raises a USER_OWES charge so
     * they show up under "You owe them"; false means they meant it as a
     * gift and nothing is owed.
     */
    repay: z.boolean().default(true),
    /**
     * The contact is chipping in for THEIR OWN ornament on this bill.
     * That money never became a debt in either direction — it just
     * reduces what they still owe you, so the funded slice raises no
     * charge at all. Anything left over falls back to `repay`.
     */
    towardTheirOwn: z.boolean().default(false),
    amount: z.number().positive(),
  })
  .refine((s) => !s.towardTheirOwn || !!s.contactId, {
    message: "Only a contact's payment can go toward their own ornament",
    path: ["towardTheirOwn"],
  })
  .refine(
    (s) =>
      [s.accountId, s.cardId, s.contactId].filter(Boolean).length === 1,
    {
      message:
        "Each payment row needs exactly one source — an account, a card, or a contact",
    },
  );

const goldAcquisitionBase = z.object({
  kind: z
    .enum(["PURCHASE", "GIFT_RECEIVED", "OPENING_STOCK"])
    .default("PURCHASE"),
  /** Becomes Investment.name — e.g. "Saravana Stores · 12 Jan bill". */
  name: z.string().trim().min(1).max(120),
  sellerName: z.string().trim().max(120).optional().nullable(),
  billNumber: z.string().trim().max(60).optional().nullable(),
  /** What the printed bill says. Reconciliation only. */
  billTotal: z.number().nonnegative().max(100_000_000).optional().nullable(),
  acquiredAt: z.string(),
  giftedByContactId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  ornaments: z.array(goldOrnamentInputSchema).min(1).max(30),
  /**
   * How the whole bill was settled — pieces kept and pieces bought for
   * other people alike, since the shop was paid once. Must sum to every
   * line total less any old-gold credit. The server works out which row
   * funded which receivable; the user never says it twice.
   */
  splits: z.array(goldTenderSplitSchema).max(10).default([]),
  /**
   * Old ornaments traded in against this bill. Their credit counts as
   * tender alongside `splits` — it is NOT netted off the new pieces,
   * which keep their full cost basis (total consideration is the bill,
   * however it was paid).
   */
  exchanges: z.array(goldExchangeItemSchema).max(20).default([]),
  /**
   * Pre-minted acquisition id from the instant-upload flow — bill files
   * are uploaded under GOLD_BILL/<clientId> before this row exists.
   * Doubles as an idempotency key: a double submit hits the primary-key
   * unique violation instead of creating a second bill.
   */
  clientId: z.string().uuid().optional().nullable(),
});

export const goldAcquisitionCreateSchema = goldAcquisitionBase
  .refine((d) => d.kind !== "GIFT_RECEIVED" || !!d.giftedByContactId, {
    message: "Pick who gifted this",
    path: ["giftedByContactId"],
  })
  .refine((d) => d.kind === "PURCHASE" || d.splits.length === 0, {
    message: "Gifts and opening stock have no payment",
    path: ["splits"],
  })
  .refine(
    (d) =>
      d.kind === "PURCHASE" || d.ornaments.every((o) => !o.boughtForContactId),
    {
      message: "Only a purchase can include ornaments bought for someone else",
      path: ["ornaments"],
    },
  )
  .refine((d) => d.kind === "PURCHASE" || d.exchanges.length === 0, {
    message: "Only a purchase can take old gold in exchange",
    path: ["exchanges"],
  })
  // superRefine rather than refine so the message can name the actual
  // shortfall. "They don't add up" is useless when the fix is "change
  // this row to ₹1,11,920".
  .superRefine((d, ctx) => {
    if (d.kind !== "PURCHASE") return;
    const own = round2(
      d.ornaments
        .filter((o) => !o.boughtForContactId)
        .reduce((a, o) => a + o.lineTotal, 0),
    );
    const all = round2(d.ornaments.reduce((a, o) => a + o.lineTotal, 0));
    const credit = round2(d.exchanges.reduce((a, e) => a + e.creditAmount, 0));
    const tender = round2(d.splits.reduce((a, s) => a + s.amount, 0));

    // Credit is capped at your OWN pieces on purpose. Beyond that, your
    // old gold would be paying for someone else's ornament, leaving that
    // receivable with no cash behind it to point at.
    if (credit > own + 0.01) {
      ctx.addIssue({
        code: "custom",
        path: ["exchanges"],
        message:
          `The old gold is credited at ${inr(credit)} but the pieces you're ` +
          `keeping only come to ${inr(own)}. Record the surplus as a separate ` +
          `sale instead of a trade-in.`,
      });
      return;
    }

    const due = round2(all - credit);
    if (Math.abs(tender - due) > 0.01) {
      ctx.addIssue({
        code: "custom",
        path: ["splits"],
        message:
          credit > 0
            ? `After the ${inr(credit)} old-gold credit, ${inr(due)} is left to pay, ` +
              `but the payment rows total ${inr(tender)}. ` +
              `${tender > due ? "Reduce them by" : "Add another"} ${inr(Math.abs(tender - due))}.`
            : `The bill comes to ${inr(due)}, but the payment rows total ` +
              `${inr(tender)}.`,
      });
    }
  })
  .refine(
    (d) =>
      d.billTotal == null ||
      Math.abs(
        d.ornaments.reduce((a, o) => a + o.lineTotal, 0) - d.billTotal,
      ) <= 1,
    { message: "Line totals don't add up to the bill total", path: ["billTotal"] },
  );

/**
 * Refines are lost by .partial(), so the PATCH route re-runs the sum
 * checks in code — same arrangement as investmentUpdateSchema.
 */
export const goldAcquisitionUpdateSchema = goldAcquisitionBase
  .partial()
  .extend({ force: z.boolean().optional() });

export const goldOrnamentUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  itemType: z.string().trim().max(40).optional().nullable(),
  assignedContactId: z.string().uuid().optional().nullable(),
  declaredValue: z
    .number()
    .nonnegative()
    .max(100_000_000)
    .optional()
    .nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const goldOrnamentDisposeSchema = z
  .object({
    kind: z.enum(["SOLD", "GIFTED"]),
    date: z.string(),
    amount: z.number().nonnegative().max(100_000_000).optional().nullable(),
    /** Buyer (SOLD) or recipient (GIFTED). */
    contactId: z.string().uuid().optional().nullable(),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine((d) => !(d.accountId && d.cardId), {
    message: "Pick either an account or a card, not both",
    path: ["accountId"],
  })
  .refine((d) => d.kind !== "SOLD" || (d.amount != null && d.amount > 0), {
    message: "Enter what you sold it for",
    path: ["amount"],
  })
  .refine((d) => d.kind !== "SOLD" || !!d.accountId || !!d.cardId, {
    message: "Pick where the money landed",
    path: ["accountId"],
  })
  .refine((d) => d.kind !== "GIFTED" || !!d.contactId, {
    message: "Pick who you gifted it to",
    path: ["contactId"],
  })
  .refine(
    (d) => d.kind !== "GIFTED" || (!d.amount && !d.accountId && !d.cardId),
    { message: "A gift moves no money", path: ["amount"] },
  );

export const goldRevalueSchema = z.object({
  ratePerGram24K: z.number().positive().max(1_000_000),
  /**
   * Stones aren't gold. Carry them at cost so a diamond-heavy piece
   * doesn't revalue as a 60% loss on the metal rate alone.
   */
  includeStonesAtCost: z.boolean().default(true),
  valuedAt: z.string().optional().nullable(),
});

export const goldOrnamentListQuerySchema = z.object({
  status: z.enum(["HELD", "SOLD", "GIFTED_OUT", "EXCHANGED", "ALL"]).default("HELD"),
  /**
   * MINE excludes pieces bought for a contact — those are THEIR asset, so
   * they don't belong in your holdings list. They stay reachable from the
   * bill and from that contact's Gold tab.
   */
  scope: z.enum(["MINE", "OTHERS", "ALL"]).default("MINE"),
  contactId: z.string().uuid().optional().nullable(),
  acquisitionId: z.string().uuid().optional().nullable(),
});

export const reminderConfirmSchema = z.object({
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  amount: z.number().positive().optional(),
  /**
   * SIP_BUY only: units allotted for this instalment. Without it the money
   * is added to the holding but the units aren't, and the holding can no
   * longer be valued at units × NAV.
   */
  quantity: z.number().positive().optional().nullable(),
  date: z.string().optional(),
  notes: z.string().trim().max(200).optional().nullable(),
});

/**
 * Insured-member: a Contact covered under an insurance policy. For HEALTH
 * policies that's the patient; for future LIFE policies it'll be the
 * beneficiary (role discriminator lands in Phase 3). Premium fields are
 * optional — when null, the member inherits the policy's premiumAmount/
 * frequency. When set, they let one policy charge different premiums per
 * insured (common for family-floater health policies with age-based slabs).
 */
const insuredMemberBase = z.object({
  contactId: z.string().uuid(),
  premiumAmount: z.number().positive().optional().nullable(),
  premiumFrequency: premiumFreqEnum.optional().nullable(),
  sumAssured: z.number().positive().optional().nullable(),
  coverageStart: z.string().optional().nullable(),
  coverageEnd: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  role: z.enum(["INSURED", "BENEFICIARY"]).optional(),
  sharePercent: z.number().min(0).max(100).optional().nullable(),
});

export const insuredMemberCreateSchema = insuredMemberBase.refine(
  (d) => d.role !== "BENEFICIARY" || d.sharePercent != null,
  { message: "Beneficiary needs a share %", path: ["sharePercent"] },
);

export const insuredMemberUpdateSchema = insuredMemberBase
  .partial()
  .extend({ active: z.boolean().optional() });

const claimStatusEnum = z.enum([
  "FILED",
  "INTIMATED",
  "UNDER_REVIEW",
  "APPROVED",
  "PARTIALLY_APPROVED",
  "REJECTED",
  "PAID",
  "CLOSED",
]);

export const insuranceClaimCreateSchema = z.object({
  insuredMemberId: z.string().uuid().optional().nullable(),
  medicalRecordId: z.string().uuid().optional().nullable(),
  vehicleId: z.string().uuid().optional().nullable(),
  claimNumber: z.string().trim().max(80).optional(),
  incidentDate: z.string(),
  filedAt: z.string().optional().nullable(),
  status: claimStatusEnum.optional(),
  claimedAmount: z.number().nonnegative().optional().nullable(),
  approvedAmount: z.number().nonnegative().optional().nullable(),
  receivedAmount: z.number().nonnegative().optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
});

export const insuranceClaimUpdateSchema = insuranceClaimCreateSchema.partial();

const vehicleKindEnum = z.enum(["BIKE", "CAR", "TRACTOR", "TRUCK", "SCOOTER", "OTHER"]);

const vehicleFuelTypeEnum = z.enum([
  "PETROL",
  "DIESEL",
  "CNG",
  "LPG",
  "ELECTRIC",
  "HYBRID",
  "OTHER",
]);

export const vehicleCreateSchema = z.object({
  ownerContactId: z.string().uuid(),
  kind: vehicleKindEnum,
  name: z.string().trim().min(1).max(80),
  make: z.string().trim().max(60).optional(),
  model: z.string().trim().max(60).optional(),
  year: z.number().int().min(1900).max(2100).optional().nullable(),
  registrationNo: z.string().trim().max(40).optional(),
  fuelType: vehicleFuelTypeEnum.optional().nullable(),
  purchaseDate: z.string().optional().nullable(),
  purchasePrice: z.number().positive().optional().nullable(),
  odometerStart: z.number().int().nonnegative().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const vehicleUpdateSchema = vehicleCreateSchema
  .partial()
  .extend({ active: z.boolean().optional() });

export const hospitalKindEnum = z.enum(["HOSPITAL", "CLINIC", "LAB", "PHARMACY", "OTHER"]);

export const hospitalCreateSchema = z.object({
  name: z.string().trim().min(1, "Name the hospital").max(120),
  kind: hospitalKindEnum.optional(),
  city: z.string().trim().max(80).optional().nullable(),
  phone: z.string().trim().max(30).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const hospitalUpdateSchema = hospitalCreateSchema.partial();

const medicalRecordFields = z.object({
  patientContactId: z.string().uuid(),
  kind: z.enum(["CHECKUP", "HOSPITALIZATION"]),
  /** The hospital — or, instead, one to add by name (an existing one of that name is reused). */
  hospitalId: z.string().uuid().optional(),
  hospital: z.object({ name: z.string().trim().min(1, "Name the hospital").max(120), kind: hospitalKindEnum.optional() }).optional(),
  /** What the visit was for: Baby, Pregnancy, Hair, Skin, Dental… */
  purpose: z.string().trim().min(1, "Say what the visit was for").max(60),
  diagnosis: z.string().trim().max(200).optional().nullable(),
  // Visit date for a CHECKUP, admission date for a HOSPITALIZATION.
  occurredAt: z.string(),
  // HOSPITALIZATION only — null/omitted while the stay is ongoing.
  dischargedAt: z.string().optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
});

export const medicalRecordCreateSchema = medicalRecordFields.refine((d) => !!d.hospitalId || !!d.hospital, {
  message: "Pick the hospital",
  path: ["hospitalId"],
});

export const medicalRecordUpdateSchema = medicalRecordFields.partial();

const vehicleDocumentKindEnum = z.enum([
  "RC",
  "FC",
  "PUC",
  "ROAD_TAX",
  "INSURANCE_COPY",
  "OTHER",
]);

export const vehicleDocumentCreateSchema = z.object({
  kind: vehicleDocumentKindEnum,
  label: z.string().trim().max(80).optional().nullable(),
  number: z.string().trim().max(80).optional().nullable(),
  issuedAt: z.string().optional().nullable(),
  expiryAt: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const vehicleDocumentUpdateSchema = vehicleDocumentCreateSchema.partial();

/* ---- Generic Attachment schemas (polymorphic per AttachmentOwnerKind) ---- */

// Must stay in sync with AttachmentOwnerKind / ATTACHMENT_POLICY in
// src/lib/attachments.ts — a kind missing here 400s on every request.
const attachmentOwnerKindEnum = z.enum([
  "VEHICLE_DOCUMENT",
  "INSURANCE_POLICY",
  "CARD_STATEMENT",
  "TRANSACTION_RECEIPT",
  "CROP_BATCH_BILL",
  "LOAN_DOCUMENT",
  "INCOME_PROOF",
  "CONTACT_DOCUMENT",
  "EVENT_DOCUMENT",
  "UTILITY_BILL",
  "SUBSCRIPTION_DOCUMENT",
  "LIVESTOCK_BATCH_DOCUMENT",
  "LIVESTOCK_CONTRACT_DOCUMENT",
  "MEDICAL_RECORD_DOCUMENT",
  "GOLD_BILL",
  "GOLD_ORNAMENT",
  "INVESTMENT_DOCUMENT",
]);

export const attachmentUploadUrlSchema = z.object({
  ownerKind: attachmentOwnerKindEnum,
  ownerId: z.string().min(1).max(64),
  filename: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(100),
  // Hard ceiling 50 MB; per-kind policy enforces tighter limits server-side.
  size: z.number().int().positive().max(50_000_000),
  // When true, skip the owner-exists check. Used by the instant-upload
  // flow where the client mints a UUID up-front and uses it both as the
  // attachment owner and as the row id of the not-yet-created parent.
  draft: z.boolean().optional(),
});

export const attachmentFinalizeSchema = z.object({
  ownerKind: attachmentOwnerKindEnum,
  ownerId: z.string().min(1).max(64),
  s3Key: z.string().min(1).max(1024),
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(100),
  sizeBytes: z.number().int().positive().max(50_000_000),
  checksum: z.string().trim().min(1).max(128).optional().nullable(),
  draft: z.boolean().optional(),
});

export const attachmentListQuerySchema = z.object({
  ownerKind: attachmentOwnerKindEnum,
  ownerId: z.string().min(1).max(64),
});

/* ---------------- Event / Trip schemas ---------------- */

const eventKindEnum = z.enum([
  "TRIP",
  "FUNCTION",
  "FESTIVAL",
  "PROJECT",
  "MEDICAL",
  "OTHER",
]);

export const eventCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: eventKindEnum.default("TRIP"),
    startedAt: z.string().min(1),
    endedAt: z.string().optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
    budget: z.number().nonnegative().optional().nullable(),
    active: z.boolean().optional(),
  })
  .refine(
    (v) => !v.endedAt || new Date(v.endedAt) >= new Date(v.startedAt),
    { message: "End date can't be before start date", path: ["endedAt"] },
  );

export const eventUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    kind: eventKindEnum.optional(),
    startedAt: z.string().min(1).optional(),
    endedAt: z.string().optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
    budget: z.number().nonnegative().optional().nullable(),
    active: z.boolean().optional(),
  })
  .refine(
    (v) => !v.startedAt || !v.endedAt || new Date(v.endedAt) >= new Date(v.startedAt),
    { message: "End date can't be before start date", path: ["endedAt"] },
  );

/* ---------------- Per-contact bulk settlement ---------------- */

/**
 * Settle one or more outstanding MemberCharge rows belonging to a single
 * contact in a single round-trip. Each line carries a partial or full
 * amount; the server creates ONE Transaction (INCOME or EXPENSE based
 * on the direction of the charges) plus one MemberChargeSettlement
 * per line. All charges must share the same `direction` so a single
 * cash flow makes sense.
 */
/**
 * What to do with money received beyond the charges it cleared. They owed
 * ₹1300 and sent ₹1500 — the extra ₹200 is one of:
 *   OBLIGATION — it flips into a debt the other way (you now owe them).
 *   GIFT       — theirs to give / yours to give, nothing owed either way.
 *   ADVANCE    — held as credit against their future charges.
 */
export const contactSettleLeftoverKindEnum = z.enum([
  "OBLIGATION",
  "GIFT",
  "ADVANCE",
]);

export const contactBulkSettleSchema = z
  .object({
    lines: z
      .array(
        z.object({
          chargeId: z.string().uuid(),
          amount: z.number().positive(),
        }),
      )
      .min(1)
      .max(50),
    /** Account or card cash flows through. Required — without it the
     *  settlements are purely audit and don't move money, which is fine
     *  if the user picks "no cash flow" — we still record the settlements. */
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    paidAt: z.string().min(1),
    notes: z.string().trim().max(200).optional().nullable(),
    /** Total cash that actually changed hands. Omit and it's assumed to
     *  equal the sum of the lines — which is exactly how every pre-leftover
     *  caller behaves, so they keep working untouched. */
    receivedAmount: z.number().positive().max(100_000_000).optional(),
    /** Only present when `receivedAmount` exceeds the allocated lines. The
     *  server recomputes the amount and refuses to take this one on trust. */
    leftover: z
      .object({
        amount: z.number().positive().max(100_000_000),
        kind: contactSettleLeftoverKindEnum,
        notes: z.string().trim().max(200).optional().nullable(),
      })
      .optional(),
    /** Settle the lines by drawing down this contact's advance credit
     *  instead of moving cash. Mutually exclusive with every cash field. */
    fundedFromAdvance: z.literal(true).optional(),
  })
  .refine((d) => !d.leftover || d.receivedAmount !== undefined, {
    message: "Send the total received amount alongside a leftover",
    path: ["receivedAmount"],
  })
  .refine(
    (d) =>
      d.receivedAmount === undefined ||
      d.receivedAmount + 0.01 >=
        d.lines.reduce((sum, l) => sum + l.amount, 0),
    {
      message: "You allocated more than the amount received",
      path: ["receivedAmount"],
    },
  )
  .refine((d) => !d.leftover || !!d.accountId || !!d.cardId, {
    message: "Pick an account to record the extra amount",
    path: ["leftover"],
  })
  .refine(
    (d) =>
      !d.fundedFromAdvance ||
      (!d.accountId && !d.cardId && !d.leftover && d.receivedAmount === undefined),
    {
      message: "Advance credit can't be combined with a cash payment",
      path: ["fundedFromAdvance"],
    },
  );

/* ---------------- Subscription schemas ---------------- */

const subscriptionCycleEnum = z.enum([
  "WEEKLY",
  "MONTHLY",
  "QUARTERLY",
  "HALF_YEARLY",
  "YEARLY",
]);

const subscriptionStatusEnum = z.enum(["ACTIVE", "PAUSED", "CANCELLED"]);

const subscriptionBase = z.object({
  name: z.string().trim().min(1).max(120),
  amount: z.number().positive().max(10_000_000),
  cycle: subscriptionCycleEnum,
  nextBillingDate: z.string().min(1),
  startedOn: z.string().min(1),
  endsOn: z.string().optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  autoPay: z.boolean().optional().default(false),
  categoryId: z.string().uuid().optional().nullable(),
  logoUrl: z.string().trim().max(500).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  status: subscriptionStatusEnum.optional().default("ACTIVE"),
});

export const subscriptionCreateSchema = subscriptionBase
  .refine((d) => !!d.accountId !== !!d.cardId, {
    message: "Pick exactly one payment source — account or card",
    path: ["accountId"],
  })
  .refine((d) => !d.endsOn || new Date(d.endsOn) >= new Date(d.startedOn), {
    message: "End date can't be before start date",
    path: ["endsOn"],
  });

export const subscriptionUpdateSchema = subscriptionBase
  .partial()
  .refine(
    (d) => {
      if (d.accountId === undefined && d.cardId === undefined) return true;
      const acc = !!d.accountId;
      const card = !!d.cardId;
      return acc !== card;
    },
    { message: "Pick exactly one payment source", path: ["accountId"] },
  );

export const subscriptionPaySchema = z.object({
  // The schedule row being confirmed. Optional — server falls back to
  // the soonest UPCOMING row when omitted.
  scheduleId: z.string().uuid().optional().nullable(),
  // Optional override of the master amount (e.g. pro-rated charge).
  amount: z.number().positive().max(10_000_000).optional(),
  // Optional override of the payment source.
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  paidOn: z.string().optional().nullable(),
  notes: z.string().trim().max(200).optional().nullable(),
});

export const subscriptionSkipSchema = z.object({
  scheduleId: z.string().uuid().optional().nullable(),
  reason: z.string().trim().max(200).optional().nullable(),
});

export const subscriptionListQuerySchema = z.object({
  status: subscriptionStatusEnum.optional(),
  cycle: subscriptionCycleEnum.optional(),
  search: z.string().trim().max(120).optional(),
});

/* ---------------- Utility provider / bill schemas ---------------- */

const utilityKindEnum = z.enum([
  "ELECTRICITY",
  "INTERNET",
  "MOBILE_POSTPAID",
  "MOBILE_PREPAID",
  "DTH",
  "GAS",
  "WATER",
  "OTHER",
]);

const utilityProviderStatusEnum = z.enum(["ACTIVE", "INACTIVE"]);
const utilityBillCycleEnum = z.enum([
  "MONTHLY",
  "BIMONTHLY",
  "QUARTERLY",
  "HALF_YEARLY",
  "YEARLY",
]);
const utilityAmountModeEnum = z.enum(["FIXED", "VARIABLE"]);

// NOTE: fields here are `.optional()` WITHOUT `.default()` on purpose.
// `utilityProviderUpdateSchema` is `.partial()` and relies on an omitted
// field parsing to `undefined` so the PATCH route can merge over the
// existing row. In Zod 4 a `.default()` survives `.partial()` and would
// turn every omitted field into its default — silently forcing prepaid/
// recurring/autoPay off and resetting status on a partial update. The
// create route supplies its own `?? fallback` for every field, so no
// default is needed here.
const utilityProviderBase = z.object({
  kind: utilityKindEnum,
  providerName: z.string().trim().min(1).max(120),
  connectionNumber: z.string().trim().max(80).optional().nullable(),
  addressLine: z.string().trim().max(240).optional().nullable(),
  accountId: z.string().uuid().optional().nullable(),
  cardId: z.string().uuid().optional().nullable(),
  autoPay: z.boolean().optional(),
  autoPayLeadDays: z.number().int().min(0).max(31).optional(),
  defaultDueDay: z.number().int().min(1).max(31).optional().nullable(),
  // Days after the statement date until the bill is due (grace period).
  // When set it takes precedence over defaultDueDay.
  gracePeriodDays: z.number().int().min(0).max(90).optional().nullable(),
  // Recurrence config.
  recurring: z.boolean().optional(),
  billingCycle: utilityBillCycleEnum.optional(),
  billingDay: z.number().int().min(1).max(31).optional().nullable(),
  // Cadence is an expectation, not a schedule (electricity). Suppresses
  // placeholder generation in favour of a "check for the bill" prompt,
  // and lets each real bill re-anchor the cursor. See utility-cycle.ts.
  cycleVaries: z.boolean().optional(),
  // ELECTRICITY only: rooftop solar on a bidirectional (net) meter — bills
  // take import and export readings. Ignored for every other kind.
  netMetered: z.boolean().optional(),
  amountMode: utilityAmountModeEnum.optional(),
  defaultAmount: z.number().positive().max(10_000_000).optional().nullable(),
  status: utilityProviderStatusEnum.optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
  // Prepaid mode — validity-clock connections (JioAirFiber, mobile
  // prepaid). Paid up front; no postpaid bill or autopay. `validUntil`
  // is the current expiry; `rechargeValidityDays` prefills the recharge
  // dialog. Mutually exclusive with `recurring` (see prepaidNotRecurring).
  prepaid: z.boolean().optional(),
  validUntil: z.string().optional().nullable(),
  rechargeValidityDays: z.number().int().min(1).max(3650).optional().nullable(),
});

// A FIXED recurring provider must carry a default amount so both the
// generator and autopay know what to charge.
function fixedNeedsAmount(d: {
  recurring?: boolean;
  amountMode?: "FIXED" | "VARIABLE";
  defaultAmount?: number | null;
}): boolean {
  if (!d.recurring || d.amountMode !== "FIXED") return true;
  return d.defaultAmount != null && d.defaultAmount > 0;
}

// Prepaid and recurring-postpaid are two different billing worlds — a
// prepaid connection is paid up front and never generates a bill, so it
// can't also be `recurring`.
function prepaidNotRecurring(d: {
  prepaid?: boolean;
  recurring?: boolean;
}): boolean {
  return !(d.prepaid && d.recurring);
}

export const utilityProviderCreateSchema = utilityProviderBase
  .refine(
    (d) => {
      if (!d.accountId && !d.cardId) return true; // default source is optional
      return !!d.accountId !== !!d.cardId;
    },
    { message: "Pick exactly one default source — account or card", path: ["accountId"] },
  )
  .refine(fixedNeedsAmount, {
    message: "Set a monthly amount for a fixed recurring bill",
    path: ["defaultAmount"],
  })
  .refine(prepaidNotRecurring, {
    message: "A prepaid connection can't also auto-generate bills",
    path: ["prepaid"],
  });

export const utilityProviderUpdateSchema = utilityProviderBase
  .partial()
  .refine(fixedNeedsAmount, {
    message: "Set a monthly amount for a fixed recurring bill",
    path: ["defaultAmount"],
  })
  .refine(prepaidNotRecurring, {
    message: "A prepaid connection can't also auto-generate bills",
    path: ["prepaid"],
  });

export const utilityAdvanceCreateSchema = z
  .object({
    amount: z.number().positive().max(10_000_000),
    date: z.string().min(1),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    notes: z.string().trim().max(200).optional().nullable(),
  })
  .refine((d) => !!d.accountId !== !!d.cardId, {
    message: "Pick exactly one source — account or card",
    path: ["accountId"],
  });

// Recharge a prepaid connection. Records the up-front payment and extends
// the provider's validity. The new expiry is derived from EITHER an
// explicit `validUntil` date OR `validityDays` added to a base date; when
// `extendFromCurrent` (default) and the plan is still live, days stack
// onto the remaining validity instead of restarting from the pay date.
export const utilityRechargeSchema = z
  .object({
    amount: z.number().positive().max(10_000_000),
    validityDays: z.number().int().min(1).max(3650).optional().nullable(),
    validUntil: z.string().optional().nullable(),
    extendFromCurrent: z.boolean().optional().default(true),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    paidOn: z.string().optional().nullable(),
    notes: z.string().trim().max(200).optional().nullable(),
  })
  .refine(
    (d) => d.validityDays != null || !!(d.validUntil && d.validUntil.trim()),
    {
      message: "Set the plan validity in days, or pick an expiry date",
      path: ["validityDays"],
    },
  )
  .refine((d) => !d.accountId || !d.cardId, {
    message: "Pick at most one source",
    path: ["accountId"],
  });

const utilityBillBase = z.object({
  clientId: z.string().uuid().optional().nullable(),
  providerId: z.string().uuid(),
  billDate: z.string().min(1),
  dueDate: z.string().min(1),
  // Actual service window printed on the bill. Optional — omitted, the
  // period is derived from the provider's nominal cycle. Recording it is
  // what keeps labels/descriptions/analytics right when a variable-
  // cadence connection (electricity) bills off its usual rhythm.
  periodFrom: z.string().optional().nullable(),
  periodTo: z.string().optional().nullable(),
  billAmount: z.number().positive().max(10_000_000),
  previousReading: z.number().nonnegative().max(99_999_999).optional().nullable(),
  currentReading: z.number().nonnegative().max(99_999_999).optional().nullable(),
  // Net-metered (solar) connections: the export register. The two above
  // are then the import register.
  exportPreviousReading: z.number().nonnegative().max(99_999_999).optional().nullable(),
  exportCurrentReading: z.number().nonnegative().max(99_999_999).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
});

/** The fields a paid bill still lets you change: its meter readings. */
export const UTILITY_BILL_READING_KEYS = [
  "previousReading",
  "currentReading",
  "exportPreviousReading",
  "exportCurrentReading",
] as const;

// A period is either fully specified or not specified — a lone endpoint
// would have the server invent the other one. Ordering is checked here so
// the routes never persist a window that ends before it starts.
function billPeriodWellFormed(d: {
  periodFrom?: string | null;
  periodTo?: string | null;
}): boolean {
  const from = d.periodFrom?.trim() || null;
  const to = d.periodTo?.trim() || null;
  if (!from && !to) return true;
  if (!from || !to) return false;
  const a = new Date(from);
  const b = new Date(to);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return false;
  return b >= a;
}

const PERIOD_ISSUE = {
  message: "Set both period dates, ending on or after the start",
  path: ["periodTo"] as PropertyKey[],
};

export const utilityBillCreateSchema = utilityBillBase.refine(
  billPeriodWellFormed,
  PERIOD_ISSUE,
);

export const utilityBillUpdateSchema = utilityBillBase
  .partial()
  .refine(billPeriodWellFormed, PERIOD_ISSUE);

export const utilityBillPaySchema = z
  .object({
    advanceApplied: z.number().nonnegative().max(10_000_000).optional().default(0),
    accountId: z.string().uuid().optional().nullable(),
    cardId: z.string().uuid().optional().nullable(),
    paidOn: z.string().optional().nullable(),
    notes: z.string().trim().max(200).optional().nullable(),
  })
  .refine(
    (d) => !d.accountId || !d.cardId,
    { message: "Pick at most one source", path: ["accountId"] },
  );

export const utilityBillListQuerySchema = z.object({
  providerId: z.string().uuid().optional(),
  status: z.enum(["paid", "unpaid", "overdue"]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  search: z.string().trim().max(120).optional(),
});

export const utilityProviderListQuerySchema = z.object({
  kind: utilityKindEnum.optional(),
  status: utilityProviderStatusEnum.optional(),
  search: z.string().trim().max(120).optional(),
});

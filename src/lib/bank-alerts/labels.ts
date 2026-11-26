/**
 * Labels shared by the bank-alerts page (client) and the server. No server
 * imports here, so the page can bundle it.
 */

export const SKIP_REASONS = {
  CARD_PAGE: "Paid from the card page",
  OWN_TRANSFER: "Transfer I record myself",
  FAILED_REVERSED: "Failed or reversed",
  NOT_MINE: "Not mine to track",
  OTHER: "Other",
} as const;

export type SkipReason = keyof typeof SKIP_REASONS;

export function isSkipReason(v: unknown): v is SkipReason {
  return typeof v === "string" && v in SKIP_REASONS;
}

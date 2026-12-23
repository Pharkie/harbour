import { ORG_SHORT_NAME } from "./org.js";

/** Why an address is on the do-not-email list (`email_suppressions.reason`). */
export type SuppressionReason = "bounce" | "complaint" | "manual";

/** The reason, to follow the address or "Their address" in a staff message. */
export const listedBecause = (reason: SuppressionReason | string, whose: string = ORG_SHORT_NAME): string =>
  reason === "complaint" ? `reported ${whose} mail as spam` : reason === "bounce" ? "is bouncing" : "is on the do-not-email list";

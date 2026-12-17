-- One charge can cover several contributions. Keep each dispute once.
CREATE TABLE payment_disputes (
  dispute_id text PRIMARY KEY,
  payment_intent_id text NOT NULL,
  amount_pennies integer NOT NULL,
  outcome text NOT NULL
);
--> statement-breakpoint
CREATE INDEX payment_disputes_intent_idx ON payment_disputes (payment_intent_id);

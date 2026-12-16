-- The schedule a Gift Aid claim is recorded against, as it was downloaded and
-- filed: one row per download, one per gift it carried with the amount it
-- carried. Recording a claim names a schedule and takes those rows, so the
-- record equals what HMRC was sent whatever has been refunded since.
-- Additive: new tables and nullable columns the previous app version never reads.
CREATE TABLE "gift_aid_schedules" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "code" text NOT NULL,
  "covers_up_to" date NOT NULL,
  "donation_count" integer NOT NULL,
  "amount_pennies" integer NOT NULL,
  "claim_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "gift_aid_schedules_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "gift_aid_schedule_items" (
  "schedule_id" uuid NOT NULL,
  "declaration_id" uuid NOT NULL,
  "pennies" integer NOT NULL,
  CONSTRAINT "gift_aid_schedule_items_schedule_id_declaration_id_pk" PRIMARY KEY("schedule_id","declaration_id")
);
--> statement-breakpoint
ALTER TABLE "gift_aid_claims" ADD COLUMN "schedule_code" text;
--> statement-breakpoint
ALTER TABLE "gift_aid_declarations" ADD COLUMN "claimed_pennies" integer;
--> statement-breakpoint
ALTER TABLE "gift_aid_schedules" ADD CONSTRAINT "gift_aid_schedules_claim_id_gift_aid_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."gift_aid_claims"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "gift_aid_schedule_items" ADD CONSTRAINT "gift_aid_schedule_items_schedule_id_gift_aid_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."gift_aid_schedules"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "gift_aid_schedule_items" ADD CONSTRAINT "gift_aid_schedule_items_declaration_id_gift_aid_declarations_id_fk" FOREIGN KEY ("declaration_id") REFERENCES "public"."gift_aid_declarations"("id") ON DELETE cascade ON UPDATE no action;

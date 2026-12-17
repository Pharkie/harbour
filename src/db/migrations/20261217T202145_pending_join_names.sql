-- The retry name belongs to one paid Checkout, never to the email alone.
CREATE TABLE pending_join_names (
  attempt_id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES memberships(id) ON DELETE CASCADE,
  first_name text NOT NULL,
  last_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX pending_join_names_membership_idx ON pending_join_names (membership_id);

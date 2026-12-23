CREATE TABLE staff_notifications (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('membership', 'treasurer')),
  state text NOT NULL CHECK (state IN ('attention', 'underway', 'resolved')),
  count integer CHECK (count >= 0),
  refund_state text CHECK (refund_state IN ('executing', 'pending', 'failed', 'confirmed')),
  version integer NOT NULL DEFAULT 0,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

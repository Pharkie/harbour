-- When a payment settled, as opposed to when its checkout was opened
-- (created_at). A donation Session lives 24 hours, so a gift can settle a day
-- after its row was made; Gift Aid cuts off on the settle time.
-- Additive: the previous app version never reads or writes it, and the trigger
-- stamps it whichever version moves the row to succeeded.
ALTER TABLE "contributions" ADD COLUMN "settled_at" timestamp with time zone;
--> statement-breakpoint
CREATE FUNCTION public.contribution_stamp_settled_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'succeeded' AND NEW.settled_at IS NULL THEN
    IF TG_OP = 'INSERT' THEN
      NEW.settled_at := NEW.created_at;
    ELSIF OLD.status IS DISTINCT FROM 'succeeded' THEN
      NEW.settled_at := now();
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER contributions_stamp_settled_at BEFORE INSERT OR UPDATE OF status ON public.contributions FOR EACH ROW EXECUTE FUNCTION public.contribution_stamp_settled_at();

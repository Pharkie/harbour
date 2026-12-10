-- event_people_attended
-- Whether a programme person (host or speaker with a record) attended, for the
-- CPD certificate. NULL: not decided, so attended by default once the event has
-- passed; false: the organiser left them out; true: ticked. Mirrors a ticket's
-- attended. Additive and nullable: the previous version never reads it.
ALTER TABLE "event_people" ADD COLUMN "attended" boolean;

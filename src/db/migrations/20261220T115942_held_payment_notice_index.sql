-- Keep the bell and payment deduplication off unrelated audit entries.
CREATE INDEX audit_log_held_notice_idx ON audit_log ((detail->>'heldPaymentNoticeKey'), created_at, id)
  WHERE (detail->>'heldPaymentNoticeKey') IS NOT NULL;

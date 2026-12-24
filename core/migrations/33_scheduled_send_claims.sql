-- When a window took on sending this message, so no other one does.
ALTER TABLE scheduled_sends ADD COLUMN claimed_at INTEGER;

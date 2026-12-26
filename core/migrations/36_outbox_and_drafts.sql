-- Sending: an email waiting to go is kept whole, so that the server can send it
-- with Blesus closed, and a failure loses nothing.
ALTER TABLE scheduled_sends ADD COLUMN job_json TEXT;
ALTER TABLE scheduled_sends ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_sends ADD COLUMN failed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_sends ADD COLUMN last_error TEXT;
ALTER TABLE scheduled_sends ADD COLUMN sent_at INTEGER;

-- Drafts: what is needed to open one again as it was.
ALTER TABLE drafts ADD COLUMN raw_html TEXT;
ALTER TABLE drafts ADD COLUMN from_account_id INTEGER;
ALTER TABLE drafts ADD COLUMN reply_key TEXT;
ALTER TABLE drafts ADD COLUMN context_json TEXT;

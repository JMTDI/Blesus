-- Kept with the body so a message downloaded ahead still offers Unsubscribe.
ALTER TABLE messages ADD COLUMN unsubscribe_json TEXT;

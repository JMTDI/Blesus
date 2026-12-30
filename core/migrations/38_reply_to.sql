-- Where the sender asked for answers to go, kept with the downloaded message.
ALTER TABLE messages ADD COLUMN reply_to TEXT;

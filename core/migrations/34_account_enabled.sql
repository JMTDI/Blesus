-- An account that's switched off keeps its settings and mail but stays out of the app.
ALTER TABLE accounts ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1;

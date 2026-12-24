-- Intentionally empty. `accounts.is_imap_only` is created by 01_initial.sql, so
-- adding it again here failed and blocked every later migration. Databases
-- created before 01 gained the column are handled in db/repair.rs.
SELECT 1;

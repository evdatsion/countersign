-- Archived threads are out of the way but kept until a person deletes them.
ALTER TABLE threads ADD COLUMN archived_at TEXT;

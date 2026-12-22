-- Retention (book section 7.6): how many days a thread is kept after its last
-- message. NULL keeps threads until someone deletes them.
ALTER TABLE projects ADD COLUMN retention_days INTEGER
  CHECK (retention_days IS NULL OR retention_days > 0);

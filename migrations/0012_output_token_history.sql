CREATE TABLE IF NOT EXISTS output_token_history (
  output_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_history_hash ON output_token_history(token_hash);
INSERT INTO output_token_history (output_id, token_hash, expires_at, created_at)
SELECT id, prev_token_hash, prev_token_expires_at, updated_at FROM outputs
WHERE prev_token_hash IS NOT NULL AND prev_token_expires_at IS NOT NULL AND prev_token_expires_at > 0;

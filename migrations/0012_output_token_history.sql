CREATE TABLE IF NOT EXISTS output_token_history (
  output_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_history_hash ON output_token_history(token_hash);

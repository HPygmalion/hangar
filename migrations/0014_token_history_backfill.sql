INSERT INTO output_token_history (output_id, token_hash, expires_at, created_at)
SELECT id, prev_token_hash, prev_token_expires_at, updated_at FROM outputs
WHERE prev_token_hash IS NOT NULL AND prev_token_expires_at IS NOT NULL AND prev_token_expires_at > 0;

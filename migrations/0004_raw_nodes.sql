ALTER TABLE sources ADD COLUMN raw_nodes_json TEXT;
ALTER TABLE sources ADD COLUMN pending_raw_nodes_json TEXT;
UPDATE sources SET raw_nodes_json = nodes_json
WHERE raw_nodes_json IS NULL
  AND ops_json = '[]'
  AND nodes_json IS NOT NULL
  AND COALESCE(length(CAST(payload_enc AS BLOB)), 0)
    + COALESCE(length(CAST(ops_json AS BLOB)), 0)
    + COALESCE(length(CAST(traffic_json AS BLOB)), 0)
    + COALESCE(length(CAST(name AS BLOB)), 0)
    + COALESCE(length(CAST(pending_nodes_json AS BLOB)), 0)
    + COALESCE(length(CAST(pending_diff_summary AS BLOB)), 0)
    + length(CAST(nodes_json AS BLOB)) * 2 <= 1400000;
UPDATE sources SET pending_raw_nodes_json = pending_nodes_json
WHERE pending_raw_nodes_json IS NULL
  AND ops_json = '[]'
  AND pending_nodes_json IS NOT NULL
  AND COALESCE(length(CAST(payload_enc AS BLOB)), 0)
    + COALESCE(length(CAST(ops_json AS BLOB)), 0)
    + COALESCE(length(CAST(traffic_json AS BLOB)), 0)
    + COALESCE(length(CAST(name AS BLOB)), 0)
    + COALESCE(length(CAST(raw_nodes_json AS BLOB)), 0)
    + COALESCE(length(CAST(nodes_json AS BLOB)), 0)
    + COALESCE(length(CAST(pending_diff_summary AS BLOB)), 0)
    + length(CAST(pending_nodes_json AS BLOB)) * 2 <= 1400000;

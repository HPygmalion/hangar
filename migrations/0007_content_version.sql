ALTER TABLE sources ADD COLUMN content_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sources ADD COLUMN snapshot_content_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sources ADD COLUMN pending_content_version INTEGER;
UPDATE sources SET snapshot_content_version = content_version;
UPDATE sources SET pending_content_version = content_version
WHERE status = 'pending_review' AND pending_content_version IS NULL;
UPDATE sources SET snapshot_ops_version = 0
WHERE raw_nodes_json IS NOT NULL AND nodes_json IS NOT NULL AND TRIM(ops_json) = '[]'
  AND json_valid(raw_nodes_json) AND json_valid(nodes_json)
  AND json_array_length(raw_nodes_json) != json_array_length(nodes_json);

UPDATE sources
SET snapshot_ops_version = 0, snapshot_content_version = 0
WHERE raw_nodes_json IS NULL AND nodes_json IS NOT NULL AND TRIM(ops_json) != '[]';

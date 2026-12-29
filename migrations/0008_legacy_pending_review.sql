UPDATE sources SET pending_content_version = NULL
WHERE status = 'pending_review' AND pending_content_version IS NOT NULL;
UPDATE sources SET snapshot_content_version = 0
WHERE raw_nodes_json IS NOT NULL AND nodes_json IS NOT NULL AND snapshot_ops_version = 0;

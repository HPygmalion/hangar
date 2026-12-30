export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('airport','self')),
  enabled INTEGER NOT NULL DEFAULT 1,
  refresh_minutes INTEGER NOT NULL DEFAULT 360,
  payload_enc TEXT,
  content_version INTEGER NOT NULL DEFAULT 1,
  snapshot_hash TEXT,
  snapshot_ops_version INTEGER NOT NULL DEFAULT 1,
  snapshot_content_version INTEGER NOT NULL DEFAULT 1,
  ops_json TEXT NOT NULL DEFAULT '[]',
  ops_version INTEGER NOT NULL DEFAULT 1,
  raw_nodes_json TEXT,
  nodes_json TEXT,
  node_count INTEGER NOT NULL DEFAULT 0,
  traffic_json TEXT,
  traffic_at INTEGER,
  traffic_stale_at INTEGER,
  status TEXT NOT NULL DEFAULT 'idle',
  last_status TEXT,
  last_error TEXT,
  last_fetch_at INTEGER,
  claim_id TEXT,
  claim_until INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  mutation_token TEXT,
  next_due_at INTEGER,
  next_retry_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  pending_ops_version INTEGER,
  pending_content_version INTEGER,
  pending_raw_nodes_json TEXT,
  pending_nodes_json TEXT,
  pending_snapshot_hash TEXT,
  pending_diff_summary TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS policy_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  desc TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  base_preset TEXT NOT NULL DEFAULT 'balanced',
  selected_rules_json TEXT,
  group_by_country INTEGER NOT NULL DEFAULT 1,
  auto_select INTEGER NOT NULL DEFAULT 1,
  custom_rules_json TEXT NOT NULL DEFAULT '[]',
  mutation_token TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  prev_token_hash TEXT,
  prev_token_expires_at INTEGER,
  format TEXT NOT NULL CHECK (format IN ('clash','singbox','surge','v2ray')),
  selection_json TEXT NOT NULL DEFAULT '{}',
  policy_template_id INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  quota_mode TEXT NOT NULL DEFAULT 'none' CHECK (quota_mode IN ('none','pulls','upstream')),
  quota_period TEXT NOT NULL DEFAULT 'monthly' CHECK (quota_period IN ('monthly','total')),
  quota_limit INTEGER,
  quota_limit_bytes INTEGER,
  userinfo_mode TEXT NOT NULL DEFAULT 'none' CHECK (userinfo_mode IN ('pinned','auto','none')),
  userinfo_source_id INTEGER,
  cache_state TEXT NOT NULL DEFAULT 'dirty' CHECK (cache_state IN ('clean','dirty','rendering')),
  cache_key TEXT,
  render_seq INTEGER NOT NULL DEFAULT 0,
  render_failures INTEGER NOT NULL DEFAULT 0,
  render_started_at INTEGER,
  render_backoff_until INTEGER,
  rendered_cache TEXT,
  cache_bytes INTEGER NOT NULL DEFAULT 0,
  cache_rendered_at INTEGER,
  last_pull_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS output_cache_prev (
  output_id INTEGER PRIMARY KEY,
  cache_key TEXT,
  rendered_cache TEXT,
  cache_bytes INTEGER NOT NULL DEFAULT 0,
  rendered_at INTEGER
);
CREATE TABLE IF NOT EXISTS output_quota_usage (
  output_id INTEGER NOT NULL,
  period_key TEXT NOT NULL,
  ok_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (output_id, period_key)
);
CREATE TABLE IF NOT EXISTS pulls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  output_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  status TEXT NOT NULL,
  cache_path TEXT NOT NULL DEFAULT 'none',
  internal_reason TEXT,
  public_msg TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  ua TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_pulls_ts ON pulls(ts);
CREATE INDEX IF NOT EXISTS idx_pulls_output_ts ON pulls(output_id, ts);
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
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_rate_limits (
  ip_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export const SEED_TEMPLATES = [
    {
        name: '主力均衡',
        desc: '均衡规则 + 国家分组（默认模板）',
        base_preset: 'balanced',
        group_by_country: 1,
        auto_select: 1,
        is_default: 1,
    },
    {
        name: '轻量精简',
        desc: '仅基础规则 + 国家分组',
        base_preset: 'minimal',
        group_by_country: 1,
        auto_select: 1,
        is_default: 0,
    },
] as const;

import { randomId, sha256Hex } from './crypto.js';
import { MIGRATION_SQL, SEED_TEMPLATES } from './schema.js';
import type { D1DatabaseLike, D1PreparedStatement, PolicyTemplateInput } from './types.js';

export type Row = Record<string, unknown>;

export function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

async function one<T = Row>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T | null> {
    return db.prepare(sql).bind(...params).first<T>();
}

async function all<T = Row>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T[]> {
    const result = await db.prepare(sql).bind(...params).all<T>();
    return result.results;
}

async function run(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<Row | null> {
    return db.prepare(sql).bind(...params).first<Row>();
}

export async function applyMigrations(db: D1DatabaseLike): Promise<void> {
    const statements = MIGRATION_SQL.split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s));
    await db.batch(statements);
}

export async function ensureSeedTemplates(db: D1DatabaseLike): Promise<void> {
    const existing = await one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM policy_templates');
    if ((existing?.n ?? 0) > 0) return;
    const now = nowSeconds();
    for (const template of SEED_TEMPLATES) {
        await db.prepare('INSERT INTO policy_templates (name, desc, is_default, base_preset, group_by_country, auto_select, custom_rules_json, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
            .bind(template.name, template.desc, template.is_default, template.base_preset, template.group_by_country, template.auto_select, '[]', now)
            .run();
    }
}

// ---------- sources ----------

const SOURCE_LIST_COLUMNS = 'id, name, kind, enabled, refresh_minutes, content_version, snapshot_hash, snapshot_ops_version, snapshot_content_version, ops_json, ops_version, node_count, traffic_json, traffic_at, traffic_stale_at, status, last_status, last_error, last_fetch_at, next_due_at, next_retry_at, retry_count, pending_ops_version, pending_content_version, pending_snapshot_hash, pending_diff_summary, version, created_at, updated_at';

export async function listSources(db: D1DatabaseLike): Promise<Row[]> {
    return all(db, `SELECT ${SOURCE_LIST_COLUMNS} FROM sources ORDER BY id ASC`);
}

export async function getSource(db: D1DatabaseLike, id: number, withPayload = false): Promise<Row | null> {
    const columns = withPayload ? '*' : SOURCE_LIST_COLUMNS;
    return one(db, `SELECT ${columns} FROM sources WHERE id = ?`, id);
}

export async function createSourceRow(db: D1DatabaseLike, input: { name: string; kind: 'airport' | 'self'; refreshMinutes: number }): Promise<number> {
    const now = nowSeconds();
    const result = await db.prepare('INSERT INTO sources (name, kind, enabled, refresh_minutes, next_due_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?) RETURNING id')
        .bind(input.name, input.kind, input.refreshMinutes, input.refreshMinutes > 0 ? now : null, now, now)
        .first<{ id: number }>();
    if (!result) throw new Error('Failed to create source');
    return result.id;
}

function sourceAssignments(fields: Record<string, unknown>, refreshDueBase?: number): { sql: string; params: unknown[] } {
    const entries = Object.entries(fields);
    const parts = entries.map(([key]) => `${key} = ?`);
    const params = entries.map(([, value]) => value);
    if (refreshDueBase !== undefined) {
        parts.push('next_due_at = CASE WHEN refresh_minutes > 0 THEN ? + refresh_minutes * 60 ELSE NULL END');
        params.push(refreshDueBase);
    }
    return { sql: parts.join(', '), params };
}

export async function updateSource(
    db: D1DatabaseLike,
    id: number,
    fields: Record<string, unknown>,
    claimId?: string,
    options: { refreshDueBase?: number; expectedContentVersion?: number } = {}
): Promise<boolean> {
    const assignment = sourceAssignments(fields, options.refreshDueBase);
    if (!assignment.sql) return true;
    const now = nowSeconds();
    if (claimId) {
        const contentGuard = options.expectedContentVersion === undefined ? '' : ' AND content_version = ?';
        const contentParams = options.expectedContentVersion === undefined ? [] : [options.expectedContentVersion];
        const row = await db.prepare(`UPDATE sources SET ${assignment.sql}, updated_at = ? WHERE id = ? AND claim_id = ? AND claim_until >= ?${contentGuard} RETURNING id`)
            .bind(...assignment.params, now, id, claimId, now, ...contentParams)
            .first<Row>();
        return Boolean(row);
    }
    await db.prepare(`UPDATE sources SET ${assignment.sql}, updated_at = ? WHERE id = ?`)
        .bind(...assignment.params, now, id)
        .run();
    return true;
}

export async function tryClaimSource(db: D1DatabaseLike, id: number, claimId: string, now: number, leaseSeconds = 180): Promise<boolean> {
    const row = await run(db,
        `UPDATE sources SET claim_id = ?, claim_until = ? WHERE id = ? AND enabled = 1 AND status != 'pending_review'
         AND (claim_id IS NULL OR claim_until IS NULL OR claim_until < ?) RETURNING id`,
        claimId, now + leaseSeconds, id, now);
    return Boolean(row);
}

export async function releaseClaim(db: D1DatabaseLike, id: number, claimId: string): Promise<void> {
    await db.prepare('UPDATE sources SET claim_id = NULL, claim_until = NULL WHERE id = ? AND claim_id = ?')
        .bind(id, claimId)
        .run();
}

export async function pickDueSourceId(db: D1DatabaseLike, now: number, excludeIds: number[] = []): Promise<number | null> {
    const excludeClause = excludeIds.length > 0
        ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})`
        : '';
    const row = await one<{ id: number }>(db,
        `SELECT id FROM sources WHERE enabled = 1 AND status != 'pending_review' AND refresh_minutes > 0
         AND (claim_id IS NULL OR claim_until IS NULL OR claim_until < ?)
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
         AND (next_due_at IS NULL OR next_due_at <= ?)${excludeClause}
         ORDER BY COALESCE(next_due_at, 0) ASC LIMIT 1`,
        now, now, now, ...excludeIds);
    return row?.id ?? null;
}

const SOURCE_SELECTION_MATCH = `CASE WHEN json_valid(selection_json)
  THEN CASE WHEN json_type(selection_json, '$.sources') = 'array'
    THEN EXISTS (SELECT 1 FROM json_each(selection_json, '$.sources') WHERE CAST(value AS INTEGER) = ?)
    ELSE 0 END
  ELSE 0 END`;

export function outputInvalidationStatementsForSource(db: D1DatabaseLike, sourceId: number, options: {
    clearCaches: boolean; now: number; guard?: string; guardParams?: unknown[];
}): D1PreparedStatement[] {
    const guardSql = options.guard ? ` AND ${options.guard}` : '';
    const guardParams = options.guardParams ?? [];
    if (options.clearCaches) {
        return [
            db.prepare(
                `UPDATE outputs SET cache_state = 'dirty', cache_key = NULL, rendered_cache = NULL,
                   cache_bytes = 0, cache_rendered_at = NULL, render_started_at = NULL,
                   render_backoff_until = NULL, render_failures = 0, version = version + 1, updated_at = ?
                 WHERE (${SOURCE_SELECTION_MATCH})${guardSql}`
            ).bind(options.now, sourceId, ...guardParams),
            db.prepare(
                `DELETE FROM output_cache_prev WHERE output_id IN (
                   SELECT id FROM outputs WHERE (${SOURCE_SELECTION_MATCH})${guardSql}
                 )`
            ).bind(sourceId, ...guardParams),
        ];
    }
    return [
        db.prepare(
            `UPDATE outputs SET cache_state = 'dirty', version = version + 1, updated_at = ?
             WHERE (${SOURCE_SELECTION_MATCH})${guardSql}`
        ).bind(options.now, sourceId, ...guardParams),
    ];
}

function templateInvalidationStatements(db: D1DatabaseLike, templateId: number, options: {
    clearCaches: boolean; now: number; guard?: string; guardParams?: unknown[];
}): D1PreparedStatement[] {
    const guardSql = options.guard ? ` AND ${options.guard}` : '';
    const guardParams = options.guardParams ?? [];
    if (options.clearCaches) {
        return [
            db.prepare(
                `UPDATE outputs SET cache_state = 'dirty', cache_key = NULL, rendered_cache = NULL,
                   cache_bytes = 0, cache_rendered_at = NULL, render_started_at = NULL,
                   render_backoff_until = NULL, render_failures = 0, version = version + 1, updated_at = ?
                 WHERE policy_template_id = ?${guardSql}`
            ).bind(options.now, templateId, ...guardParams),
            db.prepare(
                `DELETE FROM output_cache_prev WHERE output_id IN (
                   SELECT id FROM outputs WHERE policy_template_id = ?${guardSql}
                 )`
            ).bind(templateId, ...guardParams),
        ];
    }
    return [
        db.prepare(
            `UPDATE outputs SET cache_state = 'dirty', version = version + 1, updated_at = ?
             WHERE policy_template_id = ?${guardSql}`
        ).bind(options.now, templateId, ...guardParams),
    ];
}

export async function markOutputsDirtyForSource(
    db: D1DatabaseLike,
    sourceId: number,
    options: { clearCaches?: boolean } = {}
): Promise<number> {
    const results = await db.batch(outputInvalidationStatementsForSource(db, sourceId, {
        clearCaches: options.clearCaches === true, now: nowSeconds(),
    }));
    return Number((results[0]?.meta as { changes?: number } | undefined)?.changes ?? 0);
}

export async function updateSourceAndInvalidateOutputs(
    db: D1DatabaseLike,
    id: number,
    expectedVersion: number,
    fields: Record<string, unknown>,
    clearCaches = true,
    expectedOpsVersion?: number
): Promise<boolean> {
    const entries = Object.entries(fields);
    const now = nowSeconds();
    const token = randomId();
    const assignments = [
        ...entries.map(([key]) => `${key} = ?`),
        'version = version + 1',
        'mutation_token = ?',
        'updated_at = ?',
    ].join(', ');
    const guardSql = expectedOpsVersion === undefined ? 'id = ? AND version = ?' : 'id = ? AND version = ? AND ops_version = ?';
    const guardParams = expectedOpsVersion === undefined ? [id, expectedVersion] : [id, expectedVersion, expectedOpsVersion];
    const statements: D1PreparedStatement[] = [db.prepare(
        `UPDATE sources SET ${assignments} WHERE ${guardSql} RETURNING id`
    ).bind(...entries.map(([, value]) => value), token, now, ...guardParams)];
    if (clearCaches) {
        statements.push(...outputInvalidationStatementsForSource(db, id, {
            clearCaches: true, now,
            guard: 'EXISTS (SELECT 1 FROM sources WHERE id = ? AND mutation_token = ?)',
            guardParams: [id, token],
        }));
    }
    const results = await db.batch(statements);
    return Boolean(results[0]?.results[0]);
}

export async function deleteSourceAndInvalidateOutputs(db: D1DatabaseLike, id: number): Promise<void> {
    const now = nowSeconds();
    await db.batch([
        db.prepare('DELETE FROM sources WHERE id = ?').bind(id),
        ...outputInvalidationStatementsForSource(db, id, { clearCaches: true, now }),
    ]);
}

export async function updateSourceWithClaimAndInvalidateOutputs(
    db: D1DatabaseLike,
    id: number,
    fields: Record<string, unknown>,
    claimId: string,
    options: { refreshDueBase?: number; expectedContentVersion?: number } = {}
): Promise<boolean> {
    const assignment = sourceAssignments(fields, options.refreshDueBase);
    if (!assignment.sql) return true;
    const writeNow = nowSeconds();
    const token = randomId();
    const guard = 'EXISTS (SELECT 1 FROM sources WHERE id = ? AND mutation_token = ?)';
    const contentGuard = options.expectedContentVersion === undefined ? '' : ' AND content_version = ?';
    const contentParams = options.expectedContentVersion === undefined ? [] : [options.expectedContentVersion];
    const results = await db.batch([
        db.prepare(`UPDATE sources SET ${assignment.sql}, mutation_token = ?, updated_at = ? WHERE id = ? AND claim_id = ? AND claim_until >= ?${contentGuard} RETURNING id`)
            .bind(...assignment.params, token, writeNow, id, claimId, writeNow, ...contentParams),
        ...outputInvalidationStatementsForSource(db, id, {
            clearCaches: false, now: writeNow, guard, guardParams: [id, token],
        }),
    ]);
    return Boolean(results[0]?.results[0]);
}

export type SaveSourceOperatorsResult =
    | { ok: true; enabled: boolean; opsVersion: number; claimId: string }
    | { ok: false; reason: 'not_found' | 'pending_review' | 'busy' | 'version_conflict' };

export async function saveSourceOperatorsAndClaim(
    db: D1DatabaseLike,
    id: number,
    operatorsJson: string,
    expectedOpsVersion: number,
    leaseSeconds = 180
): Promise<SaveSourceOperatorsResult> {
    const now = nowSeconds();
    const claimId = randomId();
    const token = randomId();
    const row = await db.prepare(
        `UPDATE sources SET ops_json = ?, ops_version = ops_version + 1,
           claim_id = CASE WHEN enabled = 1 THEN ? ELSE claim_id END,
           claim_until = CASE WHEN enabled = 1 THEN ? ELSE claim_until END,
           mutation_token = ?, updated_at = ?
         WHERE id = ? AND status != 'pending_review' AND ops_version = ?
           AND (claim_id IS NULL OR claim_until IS NULL OR claim_until < ?)
         RETURNING id, enabled, ops_version`
    ).bind(operatorsJson, claimId, now + leaseSeconds, token, now, id, expectedOpsVersion, now)
        .first<{ id: number; enabled: number; ops_version: number }>();
    if (row) {
        return { ok: true, enabled: Number(row.enabled) === 1, opsVersion: Number(row.ops_version), claimId };
    }
    const current = await getSource(db, id, true);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status === 'pending_review') return { ok: false, reason: 'pending_review' };
    if (Number(current.ops_version ?? 0) !== expectedOpsVersion) return { ok: false, reason: 'version_conflict' };
    return { ok: false, reason: 'busy' };
}

// ---------- templates ----------

export async function listTemplates(db: D1DatabaseLike): Promise<Row[]> {
    return all(db, 'SELECT * FROM policy_templates ORDER BY is_default DESC, id ASC');
}

export async function getTemplate(db: D1DatabaseLike, id: number): Promise<Row | null> {
    return one(db, 'SELECT * FROM policy_templates WHERE id = ?', id);
}

export async function createTemplate(db: D1DatabaseLike, input: PolicyTemplateInput): Promise<Row> {
    const now = nowSeconds();
    const insert = db.prepare(
        'INSERT INTO policy_templates (name, desc, is_default, base_preset, selected_rules_json, group_by_country, auto_select, custom_rules_json, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?) RETURNING *'
    ).bind(
        input.name, input.desc ?? null, input.is_default ? 1 : 0,
        input.base_preset ?? 'balanced', input.selected_rules_json ?? null, input.group_by_country === false ? 0 : 1,
        input.auto_select === false ? 0 : 1, input.custom_rules_json ?? '[]', now
    );
    if (!input.is_default) {
        const row = await insert.first<Row>();
        if (!row) throw new Error('Failed to create template');
        return row;
    }
    const results = await db.batch([
        insert,
        db.prepare(
            `UPDATE policy_templates SET is_default = 0, version = version + 1, updated_at = ?
             WHERE id != last_insert_rowid() AND is_default = 1
               AND EXISTS (SELECT 1 FROM policy_templates WHERE id = last_insert_rowid() AND is_default = 1)`
        ).bind(now),
    ]);
    const row = results[0]?.results[0];
    if (!row) throw new Error('Failed to create template');
    return row;
}

export async function updateTemplate(
    db: D1DatabaseLike,
    id: number,
    input: PolicyTemplateInput,
    expectedVersion: number,
    options: { invalidateOutputs?: boolean; clearCaches?: boolean } = {}
): Promise<Row | null> {
    const now = nowSeconds();
    const basePreset = input.base_preset ?? 'balanced';
    const groupByCountry = input.group_by_country === false ? 0 : 1;
    const autoSelect = input.auto_select === false ? 0 : 1;
    const customRulesJson = input.custom_rules_json ?? '[]';
    const selectedRulesJson = input.selected_rules_json === undefined ? null : input.selected_rules_json;
    const mutationToken = randomId();
    const update = db.prepare(
        `UPDATE policy_templates SET name = ?, desc = ?, is_default = ?, base_preset = ?, selected_rules_json = ?, group_by_country = ?, auto_select = ?,
         custom_rules_json = ?, mutation_token = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND version = ? RETURNING *`
    ).bind(
        input.name, input.desc ?? null, input.is_default ? 1 : 0,
        basePreset, selectedRulesJson, groupByCountry, autoSelect, customRulesJson, mutationToken, now, id, expectedVersion
    );
    const statements: D1PreparedStatement[] = [update];
    if (input.is_default) {
        statements.push(db.prepare(
            `UPDATE policy_templates SET is_default = 0, version = version + 1, updated_at = ?
             WHERE id != ? AND is_default = 1
               AND EXISTS (SELECT 1 FROM policy_templates WHERE id = ? AND version = ? AND is_default = 1)`
        ).bind(now, id, id, expectedVersion + 1));
    }
    if (options.invalidateOutputs) {
        // Bind invalidation to THIS request's mutation token: an identical
        // concurrent update that won the version race must not let a losing
        // request (0 rows updated) clear caches it does not own.
        const guard = 'EXISTS (SELECT 1 FROM policy_templates WHERE id = ? AND version = ? AND base_preset = ? AND selected_rules_json IS ? AND group_by_country = ? AND auto_select = ? AND custom_rules_json = ? AND mutation_token = ?)';
        const guardParams = [id, expectedVersion + 1, basePreset, selectedRulesJson, groupByCountry, autoSelect, customRulesJson, mutationToken];
        statements.push(...templateInvalidationStatements(db, id, {
            clearCaches: options.clearCaches === true, now, guard, guardParams,
        }));
    }
    const results = await db.batch(statements);
    const updated = results[0]?.results[0];
    if (!updated) return null;
    return updated;
}

export async function deleteTemplate(db: D1DatabaseLike, id: number): Promise<boolean> {
    const row = await db.prepare('DELETE FROM policy_templates WHERE id = ? RETURNING id').bind(id).first<Row>();
    return Boolean(row);
}

export async function deleteTemplateIfUnreferenced(
    db: D1DatabaseLike,
    id: number,
): Promise<'deleted' | 'referenced' | 'missing'> {
    const row = await db.prepare(
        `DELETE FROM policy_templates
         WHERE id = ? AND NOT EXISTS (SELECT 1 FROM outputs WHERE policy_template_id = ? AND format != 'v2ray')
         RETURNING id`
    ).bind(id, id).first<Row>();
    if (!row) {
        return (await getTemplate(db, id)) ? 'referenced' : 'missing';
    }
    // Clear a dangling settings default pointing at the deleted template.
    try {
        await db.prepare("DELETE FROM app_settings WHERE key = 'default_template_id' AND value = ?").bind(String(id)).run();
    } catch { /* app_settings may not exist on pre-0011 databases */ }
    return 'deleted';
}

export async function templateReferenceCount(db: D1DatabaseLike, id: number): Promise<number> {
    const row = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM outputs WHERE policy_template_id = ? AND format != 'v2ray'", id);
    return row?.n ?? 0;
}

export async function markOutputsDirtyForTemplate(
    db: D1DatabaseLike,
    templateId: number,
    options: { clearCaches?: boolean } = {}
): Promise<number> {
    const results = await db.batch(templateInvalidationStatements(db, templateId, {
        clearCaches: options.clearCaches === true, now: nowSeconds(),
    }));
    return Number((results[0]?.meta as { changes?: number } | undefined)?.changes ?? 0);
}

export async function deletePrevCache(db: D1DatabaseLike, outputId: number): Promise<void> {
    await db.prepare('DELETE FROM output_cache_prev WHERE output_id = ?').bind(outputId).run();
}

// ---------- outputs ----------

export interface OutputCreateInput {
    name: string;
    format: string;
    selection: Record<string, unknown>;
    policyTemplateId: number | null;
    quotaMode: string;
    quotaPeriod: string;
    quotaLimit: number | null;
    quotaLimitBytes: number | null;
    userinfoMode: string;
    userinfoSourceId: number | null;
}

export async function createOutput(db: D1DatabaseLike, tokenHash: string, tokenHint: string, input: OutputCreateInput): Promise<Row> {
    const now = nowSeconds();
    // Conditional insert: the referenced template must still exist at
    // insert time, closing the check-then-insert race with template
    // deletion (single statement, no separate existence read).
    const row = await db.prepare(
        `INSERT INTO outputs (name, token_hash, token_hint, format, selection_json, policy_template_id, enabled, quota_mode, quota_period,
         quota_limit, quota_limit_bytes, userinfo_mode, userinfo_source_id, cache_state, version, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'dirty', 1, ?, ?
         WHERE ? IS NULL OR EXISTS (SELECT 1 FROM policy_templates WHERE id = ?)
         RETURNING *`
    ).bind(
        input.name, tokenHash, tokenHint, input.format, JSON.stringify(input.selection), input.policyTemplateId,
        input.quotaMode, input.quotaPeriod, input.quotaLimit, input.quotaLimitBytes,
        input.userinfoMode, input.userinfoSourceId, now, now,
        input.policyTemplateId, input.policyTemplateId,
    ).first<Row>();
    if (!row) throw new Error(input.policyTemplateId ? 'Policy template not found' : 'Failed to create output');
    return row;
}

export async function getOutputById(db: D1DatabaseLike, id: number): Promise<Row | null> {
    return one(db, 'SELECT * FROM outputs WHERE id = ?', id);
}

export async function getOutputByTokenHash(db: D1DatabaseLike, tokenHash: string): Promise<Row | null> {
    return one(db, 'SELECT * FROM outputs WHERE token_hash = ?', tokenHash);
}

export async function getOutputByPrevTokenHash(db: D1DatabaseLike, tokenHash: string): Promise<Row | null> {
    const now = nowSeconds();
    const legacy = await one(db, 'SELECT * FROM outputs WHERE prev_token_hash = ? AND prev_token_expires_at IS NOT NULL AND prev_token_expires_at > ?', tokenHash, now);
    if (legacy) return legacy;
    return one(db, `SELECT o.* FROM output_token_history h JOIN outputs o ON o.id = h.output_id
        WHERE h.token_hash = ? AND h.expires_at > ? ORDER BY h.expires_at DESC LIMIT 1`, tokenHash, now);
}

export async function recordRotatedTokenHistory(db: D1DatabaseLike, outputId: number, tokenHash: string, expiresAt: number): Promise<void> {
    await db.prepare(
        'INSERT INTO output_token_history (output_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)'
    ).bind(outputId, tokenHash, expiresAt, nowSeconds()).run();
    await db.prepare('DELETE FROM output_token_history WHERE output_id = ? AND expires_at <= ?').bind(outputId, nowSeconds()).run();
}

export async function listOutputs(db: D1DatabaseLike): Promise<Row[]> {
    return all(db, `SELECT o.id, o.name, o.token_hint, o.prev_token_expires_at, o.format, o.selection_json, o.policy_template_id,
        t.name AS template_name, o.enabled, o.quota_mode, o.quota_period, o.quota_limit, o.quota_limit_bytes, o.userinfo_mode,
        o.userinfo_source_id, o.cache_state, o.cache_key, o.render_seq, o.render_failures, o.render_started_at, o.render_backoff_until,
        o.cache_bytes, o.cache_rendered_at, o.last_pull_at, o.version, o.created_at, o.updated_at,
        CASE WHEN o.rendered_cache IS NOT NULL AND length(o.rendered_cache) > 0 THEN 1 ELSE 0 END AS has_rendered_cache
        FROM outputs o LEFT JOIN policy_templates t ON t.id = o.policy_template_id ORDER BY o.id ASC`);
}

export async function updateOutputColumns(db: D1DatabaseLike, id: number, fields: Record<string, unknown>): Promise<void> {
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
    await db.prepare(`UPDATE outputs SET ${assignments}, updated_at = ? WHERE id = ?`)
        .bind(...entries.map(([, value]) => value), nowSeconds(), id)
        .run();
}

export async function updateOutputPinMetaCas(
    db: D1DatabaseLike,
    id: number,
    expectedVersion: number,
    expectedSelectionJson: string,
    nextSelectionJson: string
): Promise<boolean> {
    const row = await db.prepare(
        `UPDATE outputs SET selection_json = ?, updated_at = ?
         WHERE id = ? AND version = ? AND selection_json = ? RETURNING id`
    ).bind(nextSelectionJson, nowSeconds(), id, expectedVersion, expectedSelectionJson).first<Row>();
    return Boolean(row);
}

export async function updateOutputCas(
    db: D1DatabaseLike,
    id: number,
    fields: Record<string, unknown>,
    expectedVersion: number,
    clearPrevCache = false
): Promise<Row | null> {
    const entries = Object.entries(fields);
    if (entries.length === 0) return getOutputById(db, id);
    const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
    const bindTemplateId = Object.prototype.hasOwnProperty.call(fields, 'policy_template_id') && fields.policy_template_id !== null && fields.policy_template_id !== undefined
        ? Number(fields.policy_template_id) : null;
    const templateGuardSql = bindTemplateId !== null && Number.isFinite(bindTemplateId)
        ? ' AND EXISTS (SELECT 1 FROM policy_templates WHERE id = ?)' : '';
    const statement = db.prepare(`UPDATE outputs SET ${assignments}, updated_at = ? WHERE id = ? AND version = ?${templateGuardSql} RETURNING *`)
        .bind(...entries.map(([, value]) => value), nowSeconds(), id, expectedVersion, ...(templateGuardSql ? [bindTemplateId] : []));
    if (!clearPrevCache) return statement.first<Row>();
    const resultingVersion = fields.version !== undefined ? Number(fields.version) : expectedVersion;
    const results = await db.batch([
        statement,
        db.prepare(
            `DELETE FROM output_cache_prev WHERE output_id = ?
             AND EXISTS (SELECT 1 FROM outputs WHERE id = ? AND version = ? AND cache_key IS NULL)`
        ).bind(id, id, resultingVersion),
    ]);
    return (results[0]?.results[0] as Row | undefined) ?? null;
}

export async function claimRenderAndRotatePrev(
    db: D1DatabaseLike,
    id: number,
    configVersion: number,
    expectedSeq: number,
    now: number,
    cacheKey: string
): Promise<{ renderSeq: number; renderFailures: number } | null> {
    const results = await db.batch([
        db.prepare(
            `UPDATE outputs SET cache_state = 'rendering', render_seq = render_seq + 1, render_started_at = ?, render_backoff_until = NULL
             WHERE id = ? AND version = ? AND render_seq = ? AND cache_state != 'rendering'
               AND (cache_state != 'clean' OR cache_key IS NULL OR cache_key != ?)
             RETURNING render_seq, render_failures`
        ).bind(now, id, configVersion, expectedSeq, cacheKey),
        db.prepare(
            `INSERT INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at)
             SELECT id, cache_key, rendered_cache, cache_bytes, COALESCE(cache_rendered_at, ?)
             FROM outputs
             WHERE id = ? AND version = ? AND render_seq = ? AND cache_state = 'rendering'
               AND rendered_cache IS NOT NULL AND length(rendered_cache) > 0
             ON CONFLICT(output_id) DO UPDATE SET
               cache_key = excluded.cache_key,
               rendered_cache = excluded.rendered_cache,
               cache_bytes = excluded.cache_bytes,
               rendered_at = excluded.rendered_at`
        ).bind(now, id, configVersion, expectedSeq + 1),
    ]);
    const claimed = results[0]?.results[0] as { render_seq?: number; render_failures?: number } | undefined;
    const renderSeq = Number(claimed?.render_seq ?? 0);
    if (!renderSeq) return null;
    return { renderSeq, renderFailures: Number(claimed?.render_failures ?? 0) };
}

export async function updateOutputRenderCas(db: D1DatabaseLike, id: number, fields: Record<string, unknown>, renderSeq: number, configVersion: number): Promise<boolean> {
    const entries = Object.entries(fields);
    if (entries.length === 0) return true;
    const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
    const row = await db.prepare(
        `UPDATE outputs SET ${assignments}, updated_at = ?
         WHERE id = ? AND render_seq = ? AND version = ? AND cache_state = 'rendering'
         RETURNING id`
    )
        .bind(...entries.map(([, value]) => value), nowSeconds(), id, renderSeq, configVersion)
        .first<Row>();
    return Boolean(row);
}

export async function recoverStaleRender(
    db: D1DatabaseLike,
    id: number,
    configVersion: number,
    renderSeq: number,
    backoffUntil: number
): Promise<boolean> {
    const row = await db.prepare(
        `UPDATE outputs SET cache_state = 'dirty', render_started_at = NULL,
           render_failures = render_failures + 1, render_backoff_until = ?
         WHERE id = ? AND version = ? AND render_seq = ? AND cache_state = 'rendering'
         RETURNING id`
    ).bind(backoffUntil, id, configVersion, renderSeq).first<Row>();
    return Boolean(row);
}

export async function deleteOutput(db: D1DatabaseLike, id: number): Promise<void> {
    await db.batch([
        db.prepare('DELETE FROM output_token_history WHERE output_id = ?').bind(id),
        db.prepare('DELETE FROM output_cache_prev WHERE output_id = ?').bind(id),
        db.prepare('DELETE FROM output_quota_usage WHERE output_id = ?').bind(id),
        db.prepare('DELETE FROM outputs WHERE id = ?').bind(id),
    ]);
}

export async function getPrevCache(db: D1DatabaseLike, outputId: number): Promise<Row | null> {
    return one(db, 'SELECT * FROM output_cache_prev WHERE output_id = ?', outputId);
}

export function periodKeyFor(period: string, now = new Date()): string {
    if (period === 'total') return '__total__';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(now);
}

export async function quotaCount(db: D1DatabaseLike, outputId: number, periodKey: string): Promise<number> {
    const row = await one<{ ok_count: number }>(db, 'SELECT ok_count FROM output_quota_usage WHERE output_id = ? AND period_key = ?', outputId, periodKey);
    return row?.ok_count ?? 0;
}

export async function tryConsumeQuota(db: D1DatabaseLike, outputId: number, periodKey: string, limit: number): Promise<boolean> {
    const now = nowSeconds();
    await db.prepare('INSERT OR IGNORE INTO output_quota_usage (output_id, period_key, ok_count, updated_at) VALUES (?, ?, 0, ?)')
        .bind(outputId, periodKey, now)
        .run();
    const row = await db.prepare(
        'UPDATE output_quota_usage SET ok_count = ok_count + 1, updated_at = ? WHERE output_id = ? AND period_key = ? AND ok_count < ? RETURNING ok_count'
    ).bind(now, outputId, periodKey, limit)
        .first<Row>();
    return Boolean(row);
}

export async function tryConsumeQuotaFenced(
    db: D1DatabaseLike,
    outputId: number,
    periodKey: string,
    limit: number,
    expectedVersion: number,
    tokenHash: string
): Promise<'ok' | 'exhausted' | 'conflict'> {
    const now = nowSeconds();
    const row = await db.prepare(
        `INSERT INTO output_quota_usage (output_id, period_key, ok_count, updated_at)
         SELECT id, ?, 1, ?
         FROM outputs
         WHERE id = ? AND version = ? AND token_hash = ? AND enabled = 1
           AND quota_mode = 'pulls' AND quota_limit = ? AND quota_limit > 0
         ON CONFLICT(output_id, period_key) DO UPDATE SET
           ok_count = output_quota_usage.ok_count + 1,
           updated_at = excluded.updated_at
         WHERE output_quota_usage.ok_count < (
           SELECT quota_limit FROM outputs
           WHERE id = excluded.output_id AND version = ? AND token_hash = ? AND enabled = 1
             AND quota_mode = 'pulls' AND quota_limit = ?
         )
         RETURNING ok_count`
    ).bind(periodKey, now, outputId, expectedVersion, tokenHash, limit, expectedVersion, tokenHash, limit).first<Row>();
    if (row) return 'ok';
    const current = await getOutputById(db, outputId);
    if (!current
        || Number(current.version) !== expectedVersion
        || String(current.token_hash) !== tokenHash
        || Number(current.enabled) !== 1
        || String(current.quota_mode) !== 'pulls'
        || Number(current.quota_limit) !== limit) {
        return 'conflict';
    }
    return 'exhausted';
}

export async function touchOutputLastPullCas(
    db: D1DatabaseLike,
    id: number,
    expectedVersion: number,
    tokenHash: string,
    now: number
): Promise<boolean> {
    const row = await db.prepare(
        `UPDATE outputs SET last_pull_at = ?, updated_at = ?
         WHERE id = ? AND version = ? AND token_hash = ? AND enabled = 1
         RETURNING id`
    ).bind(now, now, id, expectedVersion, tokenHash).first<Row>();
    return Boolean(row);
}

export async function recordPull(db: D1DatabaseLike, input: {
    outputId: number; status: string; cachePath?: string; internalReason?: string | null;
    publicMsg?: string | null; bytes?: number; ua?: string; ip?: string;
}): Promise<void> {
    const ipHash = input.ip ? (await sha256Hex(input.ip)).slice(0, 32) : null;
    await db.prepare(
        'INSERT INTO pulls (output_id, ts, status, cache_path, internal_reason, public_msg, bytes, ua, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(input.outputId, nowSeconds(), input.status, input.cachePath ?? 'none', input.internalReason ?? null, input.publicMsg ?? null, input.bytes ?? 0, input.ua ?? null, ipHash)
        .run();
}

export async function listPulls(db: D1DatabaseLike, outputId?: number, limit = 100, status?: string, sinceTs = 0): Promise<Row[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (outputId) { conditions.push('output_id = ?'); params.push(outputId); }
    if (status && status !== 'all') { conditions.push('status = ?'); params.push(status); }
    if (sinceTs > 0) { conditions.push('ts >= ?'); params.push(sinceTs); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return all(db, `SELECT * FROM pulls ${where} ORDER BY ts DESC, id DESC LIMIT ?`, ...params, limit);
}

export async function cleanupPulls(db: D1DatabaseLike, cutoff: number, maxRows = 5000): Promise<number> {
    const result = await db.prepare('DELETE FROM pulls WHERE id IN (SELECT id FROM pulls WHERE ts < ? ORDER BY ts ASC LIMIT ?)')
        .bind(cutoff, maxRows)
        .run();
    return Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
}

// ---------- login rate limits ----------

export async function reserveLoginAttempt(db: D1DatabaseLike, ipHash: string, windowStart: number, maxAttempts: number): Promise<number | null> {
    const now = nowSeconds();
    const row = await db.prepare(
        `INSERT INTO login_rate_limits (ip_hash, window_start, fail_count, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(ip_hash) DO UPDATE SET
           window_start = excluded.window_start,
           fail_count = CASE WHEN login_rate_limits.window_start = excluded.window_start THEN login_rate_limits.fail_count + 1 ELSE 1 END,
           updated_at = excluded.updated_at
         WHERE login_rate_limits.window_start != excluded.window_start OR login_rate_limits.fail_count < ?
         RETURNING fail_count`
    ).bind(ipHash, windowStart, now, maxAttempts).first<{ fail_count: number }>();
    return row ? row.fail_count : null;
}

export async function resetLoginFailures(db: D1DatabaseLike, ipHash: string): Promise<void> {
    await db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').bind(ipHash).run();
}

// ---------- app settings ----------

export async function getAppSettings(db: D1DatabaseLike): Promise<Record<string, string>> {
    const rows = await all(db, 'SELECT key, value FROM app_settings');
    const out: Record<string, string> = {};
    for (const row of rows) out[String(row.key)] = String(row.value ?? '');
    return out;
}

export async function setAppSettings(db: D1DatabaseLike, values: Record<string, string>): Promise<void> {
    const now = nowSeconds();
    const statements = Object.entries(values).map(([key, value]) => db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(key, value, now));
    if (statements.length > 0) await db.batch(statements);
}

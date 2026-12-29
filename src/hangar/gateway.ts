import { sha256Hex } from './crypto.js';
import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import { renderFromNodesAndTemplate } from './render.js';
import {
    claimRenderAndRotatePrev, getOutputByPrevTokenHash, getOutputByTokenHash, getPrevCache, getSource, getTemplate,
    nowSeconds, periodKeyFor, quotaCount, recordPull, tryConsumeQuota,
    updateOutputColumns, updateOutputRenderCas, type Row,
} from './store.js';
import type { D1DatabaseLike, NormalizedNode, OutputFormat, TrafficInfo } from './types.js';

export interface PullMeta {
    ua?: string;
    ip?: string;
}

export interface GatewayResult {
    status: number;
    body: string;
    contentType: string;
    cachePath: string;
    subscriptionUserinfo?: string;
}

const RENDER_LEASE_SECONDS = 120;
const MAX_PULL_ATTEMPTS = 3;

function byteLength(text: string): number {
    return new TextEncoder().encode(text).byteLength;
}

function backoffSeconds(seq: number): number {
    return Math.min(30 * 2 ** Math.max(0, seq - 1), 3600);
}

async function userinfoHeader(db: D1DatabaseLike, output: Row): Promise<string | undefined> {
    const mode = String(output.userinfo_mode ?? 'none');
    if (mode === 'none') return undefined;
    const format = (traffic: TrafficInfo) => [
        traffic.upload !== undefined ? `upload=${traffic.upload}` : null,
        traffic.download !== undefined ? `download=${traffic.download}` : null,
        traffic.total !== undefined ? `total=${traffic.total}` : null,
        traffic.expire !== undefined ? `expire=${traffic.expire}` : null,
    ].filter(Boolean).join('; ');
    const sourcesToCheck: number[] = [];
    if (mode === 'pinned' && output.userinfo_source_id) {
        sourcesToCheck.push(Number(output.userinfo_source_id));
    } else if (mode === 'auto') {
        try {
            const selection = JSON.parse(String(output.selection_json ?? '{}')) as { sources?: number[] };
            for (const id of selection.sources ?? []) sourcesToCheck.push(Number(id));
        } catch { /* no selection */ }
    }
    for (const sourceId of sourcesToCheck) {
        const source = await getSource(db, sourceId, true);
        if (!source?.traffic_json) continue;
        const parsed = JSON.parse(String(source.traffic_json)) as TrafficInfo;
        if (parsed.upload !== undefined || parsed.download !== undefined || parsed.total !== undefined) return format(parsed);
    }
    return undefined;
}

async function loadSelectedNodes(db: D1DatabaseLike, output: Row): Promise<{ nodes: NormalizedNode[]; snapshotPart: string }> {
    let selection: { sources?: number[]; mode?: string; pins?: string[]; keyword?: string; excludeKeyword?: string } = {};
    try { selection = JSON.parse(String(output.selection_json ?? '{}')); } catch { selection = {}; }
    const sourceIds = Array.isArray(selection.sources) ? selection.sources.map(Number) : [];
    const nodes: NormalizedNode[] = [];
    const hashes: string[] = [];
    for (const sourceId of sourceIds) {
        const source = await getSource(db, sourceId, true);
        if (!source || Number(source.enabled) !== 1 || !source.nodes_json) continue;
        hashes.push(`${sourceId}:${String(source.snapshot_hash ?? source.updated_at ?? '')}`);
        nodes.push(...(JSON.parse(String(source.nodes_json)) as NormalizedNode[]));
    }
    let selected = nodes;
    if (selection.mode === 'pins' && Array.isArray(selection.pins)) {
        const pins = new Set(selection.pins);
        selected = nodes.filter(node => pins.has(node.nodeKey));
    } else if (selection.mode === 'filter') {
        if (selection.keyword) selected = selected.filter(node => node.name.includes(selection.keyword!));
        if (selection.excludeKeyword) selected = selected.filter(node => !node.name.includes(selection.excludeKeyword!));
    }
    return { nodes: selected, snapshotPart: hashes.join('|') };
}

function textResult(status: number, body: string, cachePath = 'none'): GatewayResult {
    return { status, body, contentType: 'text/plain; charset=utf-8', cachePath };
}

export async function handleSubPull(db: D1DatabaseLike, token: string, meta: PullMeta = {}): Promise<GatewayResult> {
    return handleSubPullAttempt(db, token, meta, 1);
}

async function handleSubPullAttempt(db: D1DatabaseLike, token: string, meta: PullMeta, attempt: number): Promise<GatewayResult> {
    const now = nowSeconds();
    const tokenHash = await sha256Hex(token);
    const output = await getOutputByTokenHash(db, tokenHash);
    if (!output) {
        const prev = await getOutputByPrevTokenHash(db, tokenHash);
        if (prev) {
            await recordPull(db, { outputId: Number(prev.id), status: 'blocked', internalReason: 'token_rotated', publicMsg: 'Token rotated', ua: meta.ua, ip: meta.ip });
            return textResult(410, '410 token_rotated: this subscription link was rotated. Create a new link in Hangar.', 'none');
        }
        return textResult(404, '404 subscription not found', 'none');
    }
    const outputId = Number(output.id);
    if (Number(output.enabled) !== 1) {
        await recordPull(db, { outputId, status: 'blocked', internalReason: 'disabled', publicMsg: 'Subscription disabled', ua: meta.ua, ip: meta.ip });
        return textResult(403, '403 subscription disabled', 'none');
    }
    const format = String(output.format) as OutputFormat;

    // Soft (upstream) quota pre-check: only when a valid pinned source has
    // fresh traffic numbers; missing/stale data fails open with a record.
    if (String(output.quota_mode) === 'upstream' && output.quota_limit_bytes && output.userinfo_source_id) {
        const source = await getSource(db, Number(output.userinfo_source_id), true);
        let traffic: TrafficInfo | null = null;
        try { traffic = source?.traffic_json ? JSON.parse(String(source.traffic_json)) as TrafficInfo : null; } catch { traffic = null; }
        const used = (traffic?.upload ?? 0) + (traffic?.download ?? 0);
        if (source && Number(source.enabled) === 1 && traffic && !source.traffic_stale_at && used >= Number(output.quota_limit_bytes)) {
            await recordPull(db, { outputId, status: 'blocked', internalReason: `upstream_quota_exceeded source=${String(source.name)}`, publicMsg: 'Subscription quota exceeded', ua: meta.ua, ip: meta.ip });
            return textResult(403, '403 subscription quota exceeded', 'none');
        }
    }

    const periodKey = periodKeyFor(String(output.quota_period ?? 'monthly'));
    if (String(output.quota_mode) === 'pulls' && output.quota_limit) {
        const count = await quotaCount(db, outputId, periodKey);
        if (count >= Number(output.quota_limit)) {
            await recordPull(db, { outputId, status: 'blocked', internalReason: 'pull_quota_exceeded', publicMsg: 'Subscription quota exceeded', ua: meta.ua, ip: meta.ip });
            return textResult(403, '403 subscription quota exceeded', 'none');
        }
    }

    const { nodes, snapshotPart } = await loadSelectedNodes(db, output);
    if (nodes.length > HANGAR_LIMITS.maxOutputNodes) {
        await recordPull(db, { outputId, status: 'error', internalReason: `output_node_limit_exceeded:${nodes.length}`, publicMsg: 'Subscription exceeds node limit', ua: meta.ua, ip: meta.ip });
        return textResult(503, '503 subscription exceeds node limit', 'none');
    }
    if (nodes.length === 0) {
        await recordPull(db, { outputId, status: 'error', internalReason: 'no_nodes', publicMsg: 'No nodes available', ua: meta.ua, ip: meta.ip });
        return textResult(503, '503 no nodes available', 'none');
    }
    let templatePart = '';
    let template: { base_preset: string; group_by_country: boolean; auto_select: boolean; custom_rules_json: string } | null = null;
    if (format !== 'v2ray') {
        const templateRow = output.policy_template_id ? await getTemplate(db, Number(output.policy_template_id)) : null;
        if (!templateRow) {
            await recordPull(db, { outputId, status: 'error', internalReason: 'missing_policy_template', publicMsg: 'Subscription is misconfigured', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription misconfigured', 'none');
        }
        template = {
            base_preset: String(templateRow.base_preset ?? 'balanced'),
            group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
            auto_select: Number(templateRow.auto_select ?? 1) === 1,
            custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
        };
        templatePart = `${templateRow.id}:${templateRow.version}:${template.base_preset}:${template.group_by_country}:${template.auto_select}:${template.custom_rules_json}`;
    }
    const cacheKey = await sha256Hex(`${format}|${templatePart}|${String(output.selection_json)}|${snapshotPart}`);

    let body: string | null = null;
    let cachePath = 'none';
    const state = String(output.cache_state ?? 'dirty');
    if (state === 'clean' && output.cache_key === cacheKey && typeof output.rendered_cache === 'string' && output.rendered_cache.length > 0) {
        body = output.rendered_cache;
        cachePath = 'hit';
    } else {
        const prev = await getPrevCache(db, outputId);
        const prevBody = typeof prev?.rendered_cache === 'string' && prev.rendered_cache.length > 0 ? String(prev.rendered_cache) : null;
        const lastGoodBody = typeof output.rendered_cache === 'string' && output.rendered_cache.length > 0 ? String(output.rendered_cache) : prevBody;
        const retryFresh = () => attempt < MAX_PULL_ATTEMPTS
            ? handleSubPullAttempt(db, token, meta, attempt + 1)
            : null;
        const startedAt = Number(output.render_started_at ?? 0);
        const seq = Number(output.render_seq ?? 0);
        const backoffUntil = Number(output.render_backoff_until ?? 0);
        const renderingStale = state === 'rendering' && (startedAt === 0 || now - startedAt > RENDER_LEASE_SECONDS);
        const inferredBackoffUntil = renderingStale && startedAt > 0 && seq > 0 ? startedAt + backoffSeconds(seq) : 0;
        const inBackoff = backoffUntil > now || inferredBackoffUntil > now || (state === 'rendering' && !renderingStale);
        if (!inBackoff && nodes.length > 0 && (template || format === 'v2ray')) {
            // Persist the render attempt BEFORE rendering so a hard kill can
            // be inferred (and backed off) by the next request.
            const claimedSeq = await claimRenderAndRotatePrev(db, outputId, Number(output.version ?? 1), seq, now, cacheKey);
            if (claimedSeq !== null) {
                try {
                    const rendered = await renderFromNodesAndTemplate(nodes, template ?? { base_preset: 'minimal', group_by_country: false, auto_select: false, custom_rules_json: '[]' }, format);
                    const bytes = byteLength(rendered);
                    if (bytes > HANGAR_LIMITS.maxRenderedCacheBytes) throw new Error('Rendered cache exceeds the size limit');
                    const committed = await updateOutputRenderCas(db, outputId, {
                        rendered_cache: rendered,
                        cache_bytes: bytes,
                        cache_key: cacheKey,
                        cache_state: 'clean',
                        cache_rendered_at: now,
                        render_started_at: null,
                        render_backoff_until: null,
                        render_seq: 0,
                    }, claimedSeq, Number(output.version ?? 1));
                    if (!committed) {
                        const retried = retryFresh();
                        if (retried) return retried;
                        await recordPull(db, { outputId, status: 'error', internalReason: 'render_cas_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
                        return textResult(503, '503 subscription changed, retry', 'none');
                    } else {
                        body = rendered;
                        cachePath = 'lazy';
                    }
                } catch (error) {
                    const failed = await updateOutputRenderCas(db, outputId, {
                        cache_state: 'dirty',
                        render_backoff_until: now + backoffSeconds(claimedSeq),
                        render_started_at: null,
                    }, claimedSeq, Number(output.version ?? 1));
                    if (!failed) {
                        const retried = retryFresh();
                        if (retried) return retried;
                        await recordPull(db, { outputId, status: 'error', internalReason: 'render_cas_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
                        return textResult(503, '503 subscription changed, retry', 'none');
                    }
                    body = lastGoodBody;
                    cachePath = lastGoodBody ? 'prev' : 'none';
                    if (!body) {
                        await recordPull(db, { outputId, status: 'error', internalReason: error instanceof Error ? error.message.slice(0, 300) : 'render_failed', publicMsg: 'Subscription render failed', ua: meta.ua, ip: meta.ip });
                        return textResult(503, '503 subscription unavailable', 'none');
                    }
                }
            } else {
                const retried = retryFresh();
                if (retried) return retried;
                await recordPull(db, { outputId, status: 'error', internalReason: 'render_claim_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
                return textResult(503, '503 subscription changed, retry', 'none');
            }
        } else {
            body = prevBody;
            cachePath = prevBody ? 'prev' : 'none';
        }
        if (!body) {
            await recordPull(db, { outputId, status: 'error', internalReason: nodes.length === 0 ? 'no_nodes' : 'no_cache', publicMsg: 'No nodes available', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 no nodes available', 'none');
        }
    }

    const userinfo = await userinfoHeader(db, output).catch(() => undefined);
    if (String(output.quota_mode) === 'pulls' && output.quota_limit) {
        const consumed = await tryConsumeQuota(db, outputId, periodKey, Number(output.quota_limit));
        if (!consumed) {
            await recordPull(db, { outputId, status: 'blocked', internalReason: 'pull_quota_exceeded_race', publicMsg: 'Subscription quota exceeded', ua: meta.ua, ip: meta.ip });
            return textResult(403, '403 subscription quota exceeded', 'none');
        }
    }

    try { await recordPull(db, { outputId, status: 'ok', cachePath, bytes: byteLength(body), ua: meta.ua, ip: meta.ip }); } catch { /* quota already consumed; delivery must not depend on logging */ }
    try { await updateOutputColumns(db, outputId, { last_pull_at: now }); } catch { /* non-critical */ }
    const contentType = format === 'clash' ? 'text/yaml; charset=utf-8' : format === 'singbox' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
    return { status: 200, body, contentType, cachePath, subscriptionUserinfo: userinfo };
}

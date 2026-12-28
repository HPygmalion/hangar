import { CryptoBox, randomId, redactSecrets, sha256Hex } from './crypto.js';
import { normalizeProxies, parseSubscriptionUserinfo } from './intake.js';
import { applyOperators } from './operators.js';
import { safeFetchText, SafeFetchError } from './safeFetch.js';
import {
    cleanupPulls, getSource, markOutputsDirtyForSource, nowSeconds, pickDueSourceId,
    releaseClaim, tryClaimSource, updateSource, type Row,
} from './store.js';
import { parseSubscriptionContent } from '../parsers/subscription/subscriptionContentParser.js';
import { ProxyParser } from '../parsers/ProxyParser.js';
import { decodeBase64, tryDecodeSubscriptionLines } from '../utils.js';
import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import type { D1DatabaseLike, HangarSourceOperator, NormalizedNode, TrafficInfo } from './types.js';
import type { ProxyNode } from '../types/index.js';

export class ConflictError extends Error {
    code = 409;
}

export class RefreshError extends Error {
    kind: string;
    constructor(kind: string, message: string) {
        super(message);
        this.kind = kind;
    }
}

function isParsedConfig(value: unknown): value is { proxies?: ProxyNode[]; config?: unknown } {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) && 'proxies' in (value as Record<string, unknown>));
}

export async function parseSubscriptionText(text: string, userAgent?: string): Promise<ProxyNode[]> {
    const meta = { format: 'unknown' as string };
    let content = text.trim();
    const decodedLines = tryDecodeSubscriptionLines(content);
    if (typeof decodedLines === 'string') content = decodedLines;
    else if (Array.isArray(decodedLines) && decodedLines.length > 0 && decodedLines.every(line => typeof line === 'string' && line.includes('://'))) {
        content = decodedLines.join('\n');
    }
    if (/^[A-Za-z0-9+/=\r\n]+$/.test(content) && content.replace(/\s+/g, '').length % 4 === 0 && !content.includes('://')) {
        try {
            const decoded = decodeBase64(content.replace(/\s+/g, ''));
            if (decoded.includes('://')) content = decoded;
        } catch { /* keep original */ }
    }
    const parsed = parseSubscriptionContent(content) as ProxyNode[] | { proxies?: ProxyNode[] } | null;
    if (isParsedConfig(parsed)) return (parsed.proxies ?? []).filter(Boolean);
    const lines = (Array.isArray(parsed) ? parsed : content.split('\n')).map(String).map(line => line.trim()).filter(Boolean);
    const proxies: ProxyNode[] = [];
    for (const line of lines) {
        if (!line.includes('://')) continue;
        const node = await ProxyParser.parse(line, userAgent);
        if (node && !Array.isArray(node) && typeof node === 'object' && (node as ProxyNode).tag) proxies.push(node as ProxyNode);
        else if (Array.isArray(node)) proxies.push(...(node as unknown as ProxyNode[]).filter(item => item?.tag));
    }
    void meta;
    return proxies;
}

export function diffSummary(oldKeys: string[], newKeys: string[]): { dropped: number; added: number; changedRatio: number; droppedRatio: number } {
    const oldSet = new Set(oldKeys);
    const newSet = new Set(newKeys);
    const removed = [...oldSet].filter(key => !newSet.has(key)).length;
    const added = [...newSet].filter(key => !oldSet.has(key)).length;
    return {
        dropped: removed,
        added,
        droppedRatio: oldKeys.length ? removed / oldKeys.length : 0,
        changedRatio: oldKeys.length ? (removed + added) / oldKeys.length : 0,
    };
}

export interface RefreshResult {
    status: 'ok' | 'pending_review';
    sourceId: number;
    nodeCount: number;
    snapshotHash: string;
    diff?: ReturnType<typeof diffSummary>;
}

export async function refreshSource(
    db: D1DatabaseLike,
    cryptoBox: CryptoBox,
    sourceId: number,
    options: { manual?: boolean; fetchText?: typeof safeFetchText } = {}
): Promise<RefreshResult> {
    const now = nowSeconds();
    const claimId = randomId();
    const claimed = await tryClaimSource(db, sourceId, claimId, now);
    if (!claimed) throw new ConflictError('Source is already being refreshed or is pending review');
    const fail = async (kind: string, message: string): Promise<never> => {
        const source = await getSource(db, sourceId, true);
        const retryCount = Number(source?.retry_count ?? 0) + 1;
        const backoffSeconds = Math.min(2 ** retryCount, 12 * 3600);
        const updated = await updateSource(db, sourceId, {
            status: 'idle',
            last_status: 'error',
            last_error: redactSecrets(message).slice(0, 500),
            last_fetch_at: now,
            next_retry_at: now + backoffSeconds,
            retry_count: retryCount,
        }, claimId);
        if (!updated) {
            await releaseClaim(db, sourceId, claimId);
            throw new ConflictError('Refresh claim lost before failure could be recorded');
        }
        await releaseClaim(db, sourceId, claimId);
        throw new RefreshError(kind, message);
    };
    try {
        const source = await getSource(db, sourceId, true);
        if (!source?.payload_enc) return await fail('parse_error', 'Source has no payload');
        const kind = String(source.kind);
        const payload = await cryptoBox.decrypt(String(source.payload_enc), `source:${sourceId}:${kind}`);
        let text = payload;
        let traffic: TrafficInfo | null = null;
        if (kind === 'airport') {
            const fetchText = options.fetchText ?? safeFetchText;
            try {
                const fetched = await fetchText(payload.trim(), { userAgent: 'Hangar/1.0' });
                text = fetched.text;
                traffic = parseSubscriptionUserinfo(fetched.subscriptionUserinfo);
            } catch (error) {
                if (error instanceof SafeFetchError) return await fail(error.kind, error.message);
                return await fail('network', error instanceof Error ? error.message : 'network error');
            }
        }
        const proxies = await parseSubscriptionText(text);
        const normalized = await normalizeProxies(proxies);
        let operators: HangarSourceOperator[] = [];
        try { operators = JSON.parse(String(source.ops_json ?? '[]')) as HangarSourceOperator[]; } catch { operators = []; }
        const processed = applyOperators(normalized, operators);
        if (processed.length === 0) return await fail('parse_error', 'Source produced zero nodes');
        if (processed.length > HANGAR_LIMITS.maxSourceNodes) {
            return await fail('payload_too_large', `Source has ${processed.length} nodes, limit is ${HANGAR_LIMITS.maxSourceNodes}`);
        }
        const nodesJson = JSON.stringify(processed);
        if (new TextEncoder().encode(nodesJson).byteLength > HANGAR_LIMITS.maxSourceNodesJsonBytes) {
            return await fail('payload_too_large', 'Source nodes_json exceeds the size limit');
        }
        const opsVersion = Number(source.ops_version ?? 1);
        const snapshotHash = await sha256Hex(`${nodesJson}|${opsVersion}`);
        const trafficFields = traffic
            ? { traffic_json: JSON.stringify(traffic), traffic_at: now, traffic_stale_at: null }
            : { traffic_json: source.traffic_json ?? null, traffic_at: source.traffic_at ?? null, traffic_stale_at: source.traffic_json ? now : null };
        const refreshMinutes = Number(source.refresh_minutes ?? 0);
        const nextDue = refreshMinutes > 0 ? now + refreshMinutes * 60 : null;

        const oldNodes: NormalizedNode[] = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : [];
        if (oldNodes.length > 0) {
            const diff = diffSummary(oldNodes.map(n => n.nodeKey), processed.map(n => n.nodeKey));
            if (diff.droppedRatio > 0.5 || diff.changedRatio > 0.5) {
                const wrotePending = await updateSource(db, sourceId, {
                    ...trafficFields,
                    status: 'pending_review',
                    last_status: 'pending_review',
                    last_error: null,
                    last_fetch_at: now,
                    next_due_at: nextDue,
                    pending_ops_version: opsVersion,
                    pending_nodes_json: nodesJson,
                    pending_snapshot_hash: snapshotHash,
                    pending_diff_summary: JSON.stringify({
                        oldCount: oldNodes.length,
                        newCount: processed.length,
                        dropped: diff.dropped,
                        added: diff.added,
                        droppedRatio: diff.droppedRatio,
                        changedRatio: diff.changedRatio,
                    }),
                }, claimId);
                if (!wrotePending) {
                    await releaseClaim(db, sourceId, claimId);
                    throw new ConflictError('Refresh claim lost before pending snapshot was saved');
                }
                await releaseClaim(db, sourceId, claimId);
                return { status: 'pending_review', sourceId, nodeCount: Number(source.node_count ?? oldNodes.length), snapshotHash, diff };
            }
        }

        const snapshotChanged = snapshotHash !== String(source.snapshot_hash ?? '');
        const wroteSnapshot = await updateSource(db, sourceId, {
            ...trafficFields,
            status: 'idle',
            last_status: 'ok',
            last_error: null,
            last_fetch_at: now,
            next_due_at: nextDue,
            next_retry_at: null,
            retry_count: 0,
            nodes_json: nodesJson,
            node_count: processed.length,
            snapshot_hash: snapshotHash,
            pending_ops_version: null,
            pending_nodes_json: null,
            pending_snapshot_hash: null,
            pending_diff_summary: null,
        }, claimId);
        if (!wroteSnapshot) {
            await releaseClaim(db, sourceId, claimId);
            throw new ConflictError('Refresh claim lost before snapshot was saved');
        }
        await releaseClaim(db, sourceId, claimId);
        if (snapshotChanged) {
            try { await markOutputsDirtyForSource(db, sourceId); } catch { /* cache_key mismatch still invalidates */ }
        }
        return { status: 'ok', sourceId, nodeCount: processed.length, snapshotHash };
    } catch (error) {
        if (error instanceof RefreshError || error instanceof ConflictError) throw error;
        return await fail('parse_error', redactSecrets(error instanceof Error ? error.message : 'refresh failed'));
    }
}

export async function acceptPendingSource(db: D1DatabaseLike, sourceId: number, expectedOpsVersion: number, expectedSnapshotHash: string): Promise<boolean> {
    const row = await db.prepare(
        `UPDATE sources SET nodes_json = pending_nodes_json,
           node_count = json_array_length(pending_nodes_json),
           snapshot_hash = pending_snapshot_hash,
           status = 'idle', pending_ops_version = NULL, pending_nodes_json = NULL,
           pending_snapshot_hash = NULL, pending_diff_summary = NULL, updated_at = ?
         WHERE id = ? AND status = 'pending_review' AND ops_version = ? AND pending_ops_version = ? AND pending_snapshot_hash = ?
         RETURNING id`
    ).bind(nowSeconds(), sourceId, expectedOpsVersion, expectedOpsVersion, expectedSnapshotHash)
        .first<Row>();
    if (!row) return false;
    try { await markOutputsDirtyForSource(db, sourceId); } catch { /* cache_key mismatch still invalidates */ }
    return true;
}

export async function discardPendingSource(db: D1DatabaseLike, sourceId: number): Promise<void> {
    await updateSource(db, sourceId, {
        status: 'idle',
        pending_ops_version: null,
        pending_nodes_json: null,
        pending_snapshot_hash: null,
        pending_diff_summary: null,
    });
}

export async function runScheduledRefresh(db: D1DatabaseLike, cryptoBox: CryptoBox): Promise<{ refreshed: number; cleaned: number }> {
    const now = nowSeconds();
    const cleaned = await cleanupPulls(db, now - 90 * 24 * 3600);
    const dueId = await pickDueSourceId(db, now);
    if (!dueId) return { refreshed: 0, cleaned };
    try {
        await refreshSource(db, cryptoBox, dueId);
        return { refreshed: 1, cleaned };
    } catch {
        return { refreshed: 0, cleaned };
    }
}

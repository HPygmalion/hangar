import { CryptoBox, randomId, redactSecrets, sha256Hex } from './crypto.js';
import { normalizeProxies, parseSubscriptionUserinfo } from './intake.js';
import { applyOperators } from './operators.js';
import { safeFetchText, SafeFetchError } from './safeFetch.js';
import {
    cleanupPulls, getAppSettings, getSource, nowSeconds, outputInvalidationStatementsForSource, pickDueSourceId,
    releaseClaim, setAppSettings, tryClaimSource, updateSource, updateSourceWithClaimAndInvalidateOutputs, type Row,
} from './store.js';
import { parseSubscriptionContent } from '../parsers/subscription/subscriptionContentParser.js';
import { ProxyParser } from '../parsers/ProxyParser.js';
import { decodeBase64, tryDecodeSubscriptionLines } from '../utils.js';
import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import type { D1DatabaseLike, HangarSourceOperator, NormalizedNode, TrafficInfo } from './types.js';
import type { ProxyNode } from '../types/index.js';

const SIZE_ENCODER = new TextEncoder();

function textBytes(value: unknown): number {
    return typeof value === 'string' ? SIZE_ENCODER.encode(value).byteLength : 0;
}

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

type RebuildResult = { ok: true; pending: boolean; fields: Record<string, unknown> } | { ok: false; message: string };

async function buildRecomputedSnapshot(
    source: Row,
    rawNodesJson: string,
    rawNodes: NormalizedNode[],
    snapshotContentVersion: number,
    extraFields: Record<string, unknown> = {}
): Promise<RebuildResult> {
    let operators: HangarSourceOperator[] = [];
    try { operators = JSON.parse(String(source.ops_json ?? '[]')) as HangarSourceOperator[]; } catch { operators = []; }
    let processed: NormalizedNode[];
    try {
        processed = applyOperators(rawNodes, operators);
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : 'Invalid operators' };
    }
    if (processed.length === 0) return { ok: false, message: '处理结果没有可用节点' };
    if (processed.length > HANGAR_LIMITS.maxSourceNodes) {
        return { ok: false, message: `处理结果超过 ${HANGAR_LIMITS.maxSourceNodes} 个节点上限` };
    }
    const nodesJson = JSON.stringify(processed);
    const rawBytes = textBytes(rawNodesJson);
    const processedBytes = textBytes(nodesJson);
    if (rawBytes > HANGAR_LIMITS.maxSourceNodesJsonBytes) {
        return { ok: false, message: 'Source raw nodes snapshot exceeds the size limit' };
    }
    if (processedBytes > HANGAR_LIMITS.maxSourceNodesJsonBytes) {
        return { ok: false, message: 'Source nodes_json exceeds the size limit' };
    }
    const metadataBytes = textBytes(source.payload_enc) + textBytes(source.ops_json)
        + textBytes(extraFields.traffic_json ?? source.traffic_json) + textBytes(source.name) + 512;
    if (rawBytes + processedBytes + metadataBytes > HANGAR_LIMITS.maxSourceRowBytes) {
        return { ok: false, message: 'Source row would exceed the size limit' };
    }
    const opsVersion = Number(source.ops_version ?? 1);
    const snapshotHash = await sha256Hex(`${nodesJson}|${opsVersion}`);
    const oldNodes: NormalizedNode[] = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : [];
    if (oldNodes.length > 0) {
        const diff = diffSummary(oldNodes.map(n => n.nodeKey), processed.map(n => n.nodeKey));
        if (diff.droppedRatio > 0.5 || diff.changedRatio > 0.5) {
            const diffSummaryJson = JSON.stringify({
                oldCount: oldNodes.length,
                newCount: processed.length,
                dropped: diff.dropped,
                added: diff.added,
                droppedRatio: diff.droppedRatio,
                changedRatio: diff.changedRatio,
            });
            const pendingRowBytes = textBytes(source.raw_nodes_json) + textBytes(source.nodes_json)
                + rawBytes + processedBytes + metadataBytes + textBytes(diffSummaryJson);
            if (pendingRowBytes > HANGAR_LIMITS.maxSourceRowBytes) {
                return { ok: false, message: 'Pending source row would exceed the size limit' };
            }
            return {
                ok: true,
                pending: true,
                fields: {
                    ...extraFields,
                    status: 'pending_review',
                    last_status: 'pending_review',
                    pending_ops_version: opsVersion,
                    pending_content_version: snapshotContentVersion,
                    pending_raw_nodes_json: rawNodesJson,
                    pending_nodes_json: nodesJson,
                    pending_snapshot_hash: snapshotHash,
                    pending_diff_summary: diffSummaryJson,
                },
            };
        }
    }
    return {
        ok: true,
        pending: false,
        fields: {
            ...extraFields,
            raw_nodes_json: rawNodesJson,
            nodes_json: nodesJson,
            node_count: processed.length,
            snapshot_hash: snapshotHash,
            snapshot_ops_version: opsVersion,
            snapshot_content_version: snapshotContentVersion,
        },
    };
}

export async function rebuildSnapshotFieldsFromRaw(source: Row): Promise<RebuildResult> {
    if (!source.raw_nodes_json) return { ok: false, message: '该源缺少原始节点快照，无法应用新算子，请先刷新源' };
    let rawNodes: NormalizedNode[];
    try {
        rawNodes = JSON.parse(String(source.raw_nodes_json)) as NormalizedNode[];
    } catch {
        return { ok: false, message: '原始节点快照损坏，请刷新源' };
    }
    const snapshotContentVersion = Number(source.snapshot_content_version ?? source.content_version ?? 1);
    return buildRecomputedSnapshot(source, String(source.raw_nodes_json), rawNodes, snapshotContentVersion);
}

export async function rebuildSnapshotFromCurrentContent(
    source: Row,
    cryptoBox: CryptoBox,
    fetchText?: typeof safeFetchText,
    overrides: { payloadText?: string; contentVersion?: number } = {}
): Promise<RebuildResult> {
    if (overrides.payloadText === undefined && !source.payload_enc) return { ok: false, message: 'Source has no payload' };
    const sourceId = Number(source.id);
    const kind = String(source.kind);
    let payload: string;
    if (overrides.payloadText !== undefined) {
        payload = overrides.payloadText;
    } else {
        try {
            payload = await cryptoBox.decrypt(String(source.payload_enc), `source:${sourceId}:${kind}`);
        } catch {
            return { ok: false, message: 'Source payload could not be decrypted' };
        }
    }
    let text = payload;
    let traffic: TrafficInfo | null = null;
    if (kind === 'airport') {
        try {
            const fetched = await (fetchText ?? safeFetchText)(payload.trim(), { userAgent: 'clash-verge/v2.6.0' });
            text = fetched.text;
            traffic = parseSubscriptionUserinfo(fetched.subscriptionUserinfo);
        } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : 'network error' };
        }
    }
    let proxies: ProxyNode[];
    let normalized: NormalizedNode[];
    try {
        proxies = await parseSubscriptionText(text);
        normalized = await normalizeProxies(proxies);
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : 'parse_error' };
    }
    const rawNodesJson = JSON.stringify(normalized);
    const trafficFields = traffic
        ? { traffic_json: JSON.stringify(traffic), traffic_at: nowSeconds(), traffic_stale_at: null }
        : { traffic_stale_at: nowSeconds() };
    const contentVersion = overrides.contentVersion ?? Number(source.content_version ?? 1);
    return buildRecomputedSnapshot(source, rawNodesJson, normalized, contentVersion, trafficFields);
}

export async function refreshSource(
    db: D1DatabaseLike,
    cryptoBox: CryptoBox,
    sourceId: number,
    options: { manual?: boolean; fetchText?: typeof safeFetchText; claimedId?: string } = {}
): Promise<RefreshResult> {
    const now = nowSeconds();
    const claimId = options.claimedId ?? randomId();
    if (!options.claimedId) {
        const claimed = await tryClaimSource(db, sourceId, claimId, now);
        if (!claimed) throw new ConflictError('Source is already being refreshed or is pending review');
    }
    let expectedContentVersion: number | undefined;
    const fail = async (kind: string, message: string): Promise<never> => {
        const source = await getSource(db, sourceId, true);
        const retryCount = Number(source?.retry_count ?? 0) + 1;
        const backoffSeconds = Math.min(2 ** retryCount, 12 * 3600);
        const updated = await updateSource(db, sourceId, {
            status: 'idle',
            last_status: 'error',
            last_error: redactSecrets(message).slice(0, 500),
            last_fetch_at: now,
            // A failed refresh leaves traffic data unverifiable: mark it
            // stale so upstream soft limits fail open instead of silently
            // enforcing the last known usage forever.
            traffic_stale_at: now,
            next_retry_at: now + backoffSeconds,
            retry_count: retryCount,
        }, claimId, { expectedContentVersion });
        if (!updated) {
            await releaseClaim(db, sourceId, claimId);
            throw new ConflictError('Refresh claim lost before failure could be recorded');
        }
        await releaseClaim(db, sourceId, claimId);
        throw new RefreshError(kind, message);
    };
    try {
        const source = await getSource(db, sourceId, true);
        if (source) expectedContentVersion = Number(source.content_version ?? 1);
        if (!source?.payload_enc) return await fail('parse_error', 'Source has no payload');
        const contentVersion = expectedContentVersion ?? Number(source.content_version ?? 1);
        const kind = String(source.kind);
        const payload = await cryptoBox.decrypt(String(source.payload_enc), `source:${sourceId}:${kind}`);
        let text = payload;
        let traffic: TrafficInfo | null = null;
        if (kind === 'airport') {
            const fetchText = options.fetchText ?? safeFetchText;
            try {
                const fetched = await fetchText(payload.trim(), { userAgent: 'clash-verge/v2.6.0' });
                text = fetched.text;
                traffic = parseSubscriptionUserinfo(fetched.subscriptionUserinfo);
            } catch (error) {
                if (error instanceof SafeFetchError) return await fail(error.kind, error.message);
                return await fail('network', error instanceof Error ? error.message : 'network error');
            }
        }
        const proxies = await parseSubscriptionText(text);
        const normalized = await normalizeProxies(proxies);
        const rawNodesJson = JSON.stringify(normalized);
        const rawBytes = textBytes(rawNodesJson);
        if (rawBytes > HANGAR_LIMITS.maxSourceNodesJsonBytes) {
            return await fail('payload_too_large', 'Source raw nodes snapshot exceeds the size limit');
        }
        let operators: HangarSourceOperator[] = [];
        try { operators = JSON.parse(String(source.ops_json ?? '[]')) as HangarSourceOperator[]; } catch { operators = []; }
        const processed = applyOperators(normalized, operators);
        if (processed.length === 0) return await fail('parse_error', 'Source produced zero nodes');
        if (processed.length > HANGAR_LIMITS.maxSourceNodes) {
            return await fail('payload_too_large', `Source has ${processed.length} nodes, limit is ${HANGAR_LIMITS.maxSourceNodes}`);
        }
        const nodesJson = JSON.stringify(processed);
        const processedBytes = textBytes(nodesJson);
        if (processedBytes > HANGAR_LIMITS.maxSourceNodesJsonBytes) {
            return await fail('payload_too_large', 'Source nodes_json exceeds the size limit');
        }
        const opsVersion = Number(source.ops_version ?? 1);
        const snapshotHash = await sha256Hex(`${nodesJson}|${opsVersion}`);
        const trafficFields = traffic
            ? { traffic_json: JSON.stringify(traffic), traffic_at: now, traffic_stale_at: null }
            : { traffic_json: source.traffic_json ?? null, traffic_at: source.traffic_at ?? null, traffic_stale_at: source.traffic_json ? now : null };
        const metadataBytes = textBytes(source.payload_enc) + textBytes(source.ops_json)
            + textBytes(trafficFields.traffic_json) + textBytes(source.name) + 512;
        if (rawBytes + processedBytes + metadataBytes > HANGAR_LIMITS.maxSourceRowBytes) {
            return await fail('payload_too_large', 'Source row would exceed the size limit');
        }

        const oldNodes: NormalizedNode[] = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : [];
        if (oldNodes.length > 0) {
            const diff = diffSummary(oldNodes.map(n => n.nodeKey), processed.map(n => n.nodeKey));
            if (diff.droppedRatio > 0.5 || diff.changedRatio > 0.5) {
                const diffSummaryJson = JSON.stringify({
                    oldCount: oldNodes.length,
                    newCount: processed.length,
                    dropped: diff.dropped,
                    added: diff.added,
                    droppedRatio: diff.droppedRatio,
                    changedRatio: diff.changedRatio,
                });
                const pendingRowBytes = textBytes(source.raw_nodes_json) + textBytes(source.nodes_json)
                    + rawBytes + processedBytes + metadataBytes + textBytes(diffSummaryJson);
                if (pendingRowBytes > HANGAR_LIMITS.maxSourceRowBytes) {
                    return await fail('payload_too_large', 'Pending source row would exceed the size limit');
                }
                const wrotePending = await updateSource(db, sourceId, {
                    ...trafficFields,
                    status: 'pending_review',
                    last_status: 'pending_review',
                    last_error: null,
                    last_fetch_at: now,
                    pending_ops_version: opsVersion,
                    pending_content_version: contentVersion,
                    pending_raw_nodes_json: rawNodesJson,
                    pending_nodes_json: nodesJson,
                    pending_snapshot_hash: snapshotHash,
                    pending_diff_summary: diffSummaryJson,
                }, claimId, { refreshDueBase: now, expectedContentVersion: contentVersion });
                if (!wrotePending) {
                    await releaseClaim(db, sourceId, claimId);
                    throw new ConflictError('Refresh claim lost or source content changed before pending snapshot was saved');
                }
                await releaseClaim(db, sourceId, claimId);
                return { status: 'pending_review', sourceId, nodeCount: Number(source.node_count ?? oldNodes.length), snapshotHash, diff };
            }
        }

        const snapshotChanged = snapshotHash !== String(source.snapshot_hash ?? '');
        const snapshotFields = {
            ...trafficFields,
            status: 'idle',
            last_status: 'ok',
            last_error: null,
            last_fetch_at: now,
            next_retry_at: null,
            retry_count: 0,
            raw_nodes_json: rawNodesJson,
            nodes_json: nodesJson,
            node_count: processed.length,
            snapshot_hash: snapshotHash,
            snapshot_ops_version: opsVersion,
            snapshot_content_version: contentVersion,
            pending_ops_version: null,
            pending_content_version: null,
            pending_raw_nodes_json: null,
            pending_nodes_json: null,
            pending_snapshot_hash: null,
            pending_diff_summary: null,
        };
        const wroteSnapshot = snapshotChanged
            ? await updateSourceWithClaimAndInvalidateOutputs(db, sourceId, snapshotFields, claimId, { refreshDueBase: now, expectedContentVersion: contentVersion })
            : await updateSource(db, sourceId, snapshotFields, claimId, { refreshDueBase: now, expectedContentVersion: contentVersion });
        if (!wroteSnapshot) {
            await releaseClaim(db, sourceId, claimId);
            throw new ConflictError('Refresh claim lost or source content changed before snapshot was saved');
        }
        await releaseClaim(db, sourceId, claimId);
        return { status: 'ok', sourceId, nodeCount: processed.length, snapshotHash };
    } catch (error) {
        if (error instanceof RefreshError || error instanceof ConflictError) throw error;
        return await fail('parse_error', redactSecrets(error instanceof Error ? error.message : 'refresh failed'));
    }
}

export async function acceptPendingSource(db: D1DatabaseLike, sourceId: number, expectedOpsVersion: number, expectedSnapshotHash: string): Promise<boolean> {
    const now = nowSeconds();
    const token = randomId();
    const guard = 'EXISTS (SELECT 1 FROM sources WHERE id = ? AND mutation_token = ?)';
    const guardParams = [sourceId, token];
    const statements = [db.prepare(
        `UPDATE sources SET nodes_json = pending_nodes_json,
           raw_nodes_json = pending_raw_nodes_json,
           node_count = json_array_length(pending_nodes_json),
           snapshot_hash = pending_snapshot_hash,
           snapshot_ops_version = ?,
           snapshot_content_version = pending_content_version,
           status = 'idle', pending_ops_version = NULL, pending_content_version = NULL, pending_raw_nodes_json = NULL, pending_nodes_json = NULL,
           pending_snapshot_hash = NULL, pending_diff_summary = NULL, mutation_token = ?, updated_at = ?
         WHERE id = ? AND status = 'pending_review' AND ops_version = ? AND pending_ops_version = ?
           AND pending_snapshot_hash = ? AND pending_content_version = content_version
         RETURNING id`
    ).bind(expectedOpsVersion, token, now, sourceId, expectedOpsVersion, expectedOpsVersion, expectedSnapshotHash)];
    statements.push(...outputInvalidationStatementsForSource(db, sourceId, {
        clearCaches: true, now, guard, guardParams,
    }));
    const results = await db.batch(statements);
    return Boolean(results[0]?.results[0]);
}

export async function discardPendingSource(db: D1DatabaseLike, sourceId: number, expectedOpsVersion: number, expectedSnapshotHash: string): Promise<boolean> {
    const now = nowSeconds();
    const row = await db.prepare(
        `UPDATE sources SET status = 'idle', pending_ops_version = NULL, pending_content_version = NULL, pending_raw_nodes_json = NULL,
           pending_nodes_json = NULL, pending_snapshot_hash = NULL, pending_diff_summary = NULL,
           mutation_token = ?, updated_at = ?
         WHERE id = ? AND status = 'pending_review' AND ops_version = ? AND pending_ops_version = ? AND pending_snapshot_hash = ?
         RETURNING id`
    ).bind(randomId(), now, sourceId, expectedOpsVersion, expectedOpsVersion, expectedSnapshotHash)
        .first<Row>();
    return Boolean(row);
}

const CLEANUP_INTERVAL_SECONDS = 86400;
const MAX_CRON_BATCH_LIMIT = 10;

export async function runScheduledRefresh(
    db: D1DatabaseLike,
    cryptoBox: CryptoBox,
    options: { batchLimit?: number } = {},
): Promise<{ refreshed: number; cleaned: number }> {
    const now = nowSeconds();
    let cleaned = 0;
    const settings = await getAppSettings(db).catch(() => ({} as Record<string, string>));
    const lastCleanup = Number.parseInt(settings.last_cleanup_at ?? '', 10);
    if (!Number.isFinite(lastCleanup) || now - lastCleanup >= CLEANUP_INTERVAL_SECONDS) {
        cleaned = await cleanupPulls(db, now - 90 * 24 * 3600);
        await setAppSettings(db, { last_cleanup_at: String(now) }).catch(() => undefined);
    }
    const rawLimit = Number(options.batchLimit ?? 1);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_CRON_BATCH_LIMIT) : 1;
    const visited: number[] = [];
    let refreshed = 0;
    for (let i = 0; i < limit; i++) {
        const dueId = await pickDueSourceId(db, now, visited);
        if (!dueId) break;
        visited.push(dueId);
        try {
            await refreshSource(db, cryptoBox, dueId);
            refreshed += 1;
        } catch {
            // refreshSource already records error & backoff; continue checking other due sources
        }
    }
    return { refreshed, cleaned };
}

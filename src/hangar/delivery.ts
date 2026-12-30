import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import { sha256Hex } from './crypto.js';
import {
    getPrevCache, getSource, getTemplate, nowSeconds, periodKeyFor, quotaCount, type Row,
} from './store.js';
import type { D1DatabaseLike, NormalizedNode, TrafficInfo } from './types.js';

export const RENDER_LEASE_SECONDS = 120;
export const MAX_PULL_ATTEMPTS = 3;

export function backoffSeconds(failures: number): number {
    return Math.min(30 * 2 ** Math.max(0, failures - 1), 3600);
}

export function positiveSafeInteger(value: unknown): number | null {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export interface OutputSelection {
    sources?: Array<number | string>;
    mode?: string;
    pins?: string[];
    keyword?: string;
    excludeKeyword?: string;
    pinMeta?: Record<string, OutputPinMeta>;
}

export interface OutputPinMeta {
    name: string;
    country?: string;
    proto?: string;
    matchIndex?: string;
}

export interface PinSuggestion {
    nodeKey: string;
    name: string;
    country: string;
    proto: string;
    matchIndex: string;
    reason: 'match_index' | 'name_proto';
}

export interface StalePinDetail {
    pin: string;
    meta: OutputPinMeta | null;
    suggestions: PinSuggestion[];
}

export function parseOutputSelection(raw: unknown): OutputSelection {
    try {
        const parsed = JSON.parse(String(raw ?? '{}')) as OutputSelection;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

export function selectionSourceIds(selection: OutputSelection): number[] {
    if (!Array.isArray(selection.sources)) return [];
    return [...new Set(selection.sources.map(Number))];
}

export function filterNodesForSelection<T extends Pick<NormalizedNode, 'name' | 'nodeKey'>>(nodes: T[], selection: OutputSelection): T[] {
    let selected = nodes;
    if (selection.mode === 'pins' && Array.isArray(selection.pins)) {
        const pins = new Set(selection.pins);
        selected = selected.filter(node => pins.has(node.nodeKey));
    } else if (selection.mode === 'filter') {
        const terms = (v?: string) => String(v ?? '').split(/[,，]/).map(x => x.trim()).filter(Boolean);
        const include = terms(selection.keyword);
        const exclude = terms(selection.excludeKeyword);
        if (include.length > 0) selected = selected.filter(node => include.some(term => node.name.includes(term)));
        if (exclude.length > 0) selected = selected.filter(node => !exclude.some(term => node.name.includes(term)));
    }
    return selected;
}

export function buildPinMeta(
    pins: string[],
    nodes: NormalizedNode[],
    existing?: Record<string, OutputPinMeta>,
    rawNodes: NormalizedNode[] = []
): Record<string, OutputPinMeta> {
    const byKey = new Map(nodes.map(node => [node.nodeKey, node]));
    const rawByKey = new Map(rawNodes.map(node => [node.nodeKey, node]));
    const result: Record<string, OutputPinMeta> = {};
    for (const pin of [...new Set(pins)]) {
        const rawNode = rawByKey.get(pin);
        const node = rawNode ?? byKey.get(pin);
        if (node) {
            const rawName = typeof node.proxy?.tag === 'string' && node.proxy.tag ? node.proxy.tag : node.name;
            result[pin] = {
                name: rawName,
                country: node.country,
                proto: String(node.proxy.type ?? ''),
                matchIndex: node.matchIndex,
            };
        } else if (existing && existing[pin]) {
            result[pin] = existing[pin];
        }
    }
    return result;
}

export type SourceDerivedState = 'ok' | 'disabled' | 'pending_review' | 'refresh_failed' | 'no_nodes' | 'not_current';

/**
 * Single source-health derivation shared by overview, source list and API.
 * Priority mirrors product copy: disabled > pending snapshot > refresh
 * failure > stale content > empty. "Online/healthy" is only `ok` — an
 * enabled source whose last refresh failed serves an old snapshot but must
 * never be reported as simply online.
 */
export function deriveSourceState(source: Record<string, unknown>): SourceDerivedState {
    if (Number(source.enabled) !== 1) return 'disabled';
    if (String(source.status ?? '') === 'pending_review') return 'pending_review';
    if (String(source.last_status ?? '') === 'error') return 'refresh_failed';
    if (!isSourceContentCurrent(source)) return 'not_current';
    if (!source.nodes_json && Number(source.node_count ?? 0) === 0) return 'no_nodes';
    if (Number(source.node_count ?? 0) === 0) return 'no_nodes';
    return 'ok';
}

export function isSourceContentCurrent(source: Record<string, unknown>): boolean {
    const contentVersion = Number(source.content_version ?? 1);
    const snapshotContentVersion = source.snapshot_content_version === undefined || source.snapshot_content_version === null
        ? contentVersion : Number(source.snapshot_content_version);
    return snapshotContentVersion === contentVersion;
}

export function stalePinDetails(selection: OutputSelection, currentNodes: Array<NormalizedNode & { rawName?: string }>): StalePinDetail[] {
    if (selection.mode !== 'pins' || !Array.isArray(selection.pins)) return [];
    const currentKeys = new Set(currentNodes.map(node => node.nodeKey));
    const activeValid = new Set(selection.pins.filter(pin => currentKeys.has(pin)));
    const metaMap = selection.pinMeta ?? {};
    return selection.pins.filter(pin => !currentKeys.has(pin)).map(pin => {
        const meta = metaMap[pin] ?? null;
        const suggestions: PinSuggestion[] = [];
        if (meta) {
            const seen = new Set<string>();
            for (const node of currentNodes) {
                if (activeValid.has(node.nodeKey)) continue;
                const proto = String(node.proxy.type ?? '');
                const byMatchIndex = Boolean(meta.matchIndex && node.matchIndex === meta.matchIndex);
                const byNameProto = Boolean(meta.name && (!meta.proto || proto === meta.proto)
                    && (node.name === meta.name || node.rawName === meta.name));
                if (!byMatchIndex && !byNameProto) continue;
                if (seen.has(node.nodeKey)) continue;
                seen.add(node.nodeKey);
                suggestions.push({
                    nodeKey: node.nodeKey,
                    name: node.name,
                    country: node.country,
                    proto,
                    matchIndex: node.matchIndex,
                    reason: byMatchIndex ? 'match_index' : 'name_proto',
                });
            }
            suggestions.sort((a, b) => a.reason === b.reason ? a.name.localeCompare(b.name) : a.reason === 'match_index' ? -1 : 1);
        }
        return { pin, meta, suggestions: suggestions.slice(0, 5) };
    });
}

export async function loadNodesForSelection(db: D1DatabaseLike, selection: OutputSelection): Promise<NormalizedNode[]> {
    const { nodes } = await loadSelectedNodesForSelection(db, selection);
    return nodes;
}

async function loadSelectedNodesForSelection(db: D1DatabaseLike, selection: OutputSelection): Promise<{ nodes: NormalizedNode[]; snapshotPart: string }> {
    const nodes: NormalizedNode[] = [];
    const hashes: string[] = [];
    for (const sourceId of selectionSourceIds(selection)) {
        const source = await getSource(db, sourceId, true);
        if (!source || Number(source.enabled) !== 1 || !source.nodes_json) continue;
        if (!isSourceContentCurrent(source)) continue;
        hashes.push(`${sourceId}:${String(source.snapshot_hash ?? source.updated_at ?? '')}`);
        nodes.push(...(JSON.parse(String(source.nodes_json)) as NormalizedNode[]));
    }
    return { nodes: filterNodesForSelection(nodes, selection), snapshotPart: hashes.join('|') };
}

export async function loadSelectedNodesForOutput(db: D1DatabaseLike, output: Row): Promise<{ nodes: NormalizedNode[]; snapshotPart: string }> {
    return loadSelectedNodesForSelection(db, parseOutputSelection(output.selection_json));
}

export interface TemplateSpec {
    base_preset: string;
    selected_rules_json: string | null;
    group_by_country: boolean;
    auto_select: boolean;
    custom_rules_json: string;
}

export function templateSpecFromRow(row: Row): TemplateSpec {
    return {
        base_preset: String(row.base_preset ?? 'balanced'),
        selected_rules_json: row.selected_rules_json === null || row.selected_rules_json === undefined ? null : String(row.selected_rules_json),
        group_by_country: Number(row.group_by_country ?? 1) === 1,
        auto_select: Number(row.auto_select ?? 1) === 1,
        custom_rules_json: String(row.custom_rules_json ?? '[]'),
    };
}

export type UpstreamQuotaState = 'off' | 'ok' | 'blocked' | 'fail_open' | 'invalid_config';

export interface UpstreamQuotaEvaluation {
    state: UpstreamQuotaState;
    detail: string;
    alerts: string[];
    internalReason?: string;
    pullInternalReason?: string;
}

export async function evaluateUpstreamQuota(db: D1DatabaseLike, output: Row, now = nowSeconds()): Promise<UpstreamQuotaEvaluation> {
    if (String(output.quota_mode) !== 'upstream') return { state: 'off', detail: '', alerts: [] };
    const limit = positiveSafeInteger(output.quota_limit_bytes);
    if (limit === null) {
        return { state: 'invalid_config', detail: '上游用量上限无效（历史数据），请编辑出口重新设置', alerts: [] };
    }
    const sourceId = positiveSafeInteger(output.userinfo_source_id);
    if (sourceId === null) {
        const detail = '上游软限未生效：未绑定用量源';
        return { state: 'fail_open', detail, alerts: [detail], internalReason: 'soft_limit_fail_open:unbound', pullInternalReason: 'soft_limit_fail_open:unbound' };
    }
    const source = await getSource(db, sourceId, true);
    if (!source) {
        const detail = `上游软限未生效：绑定源 #${sourceId} 不存在`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:source_missing source=${sourceId}`,
            pullInternalReason: `soft_limit_fail_open:source_missing source=${sourceId}`,
        };
    }
    const sourceName = String(source.name ?? `#${sourceId}`);
    if (Number(source.enabled) !== 1) {
        const detail = `上游软限未生效：绑定源「${sourceName}」已停用`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:source_disabled source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:source_disabled source=${sourceName}`,
        };
    }
    if (String(source.kind) !== 'airport') {
        const detail = `上游软限未生效：绑定源「${sourceName}」不是机场订阅`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:source_not_airport source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:source_not_airport source=${sourceName}`,
        };
    }
    if (!isSourceContentCurrent(source)) {
        const detail = `上游软限未生效：绑定源「${sourceName}」内容已变更，用量待核实`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:content_not_current source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:content_not_current source=${sourceName}`,
        };
    }
    if (String(source.last_status ?? '') === 'error') {
        const detail = `上游软限未生效：绑定源「${sourceName}」刷新失败，用量待核实`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:refresh_failed source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:refresh_failed source=${sourceName}`,
        };
    }
    let traffic: TrafficInfo | null = null;
    try {
        traffic = source.traffic_json ? JSON.parse(String(source.traffic_json)) as TrafficInfo : null;
    } catch {
        traffic = null;
    }
    if (!traffic) {
        const detail = `上游软限未生效：绑定源「${sourceName}」缺少流量数据`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:traffic_missing source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:traffic_missing source=${sourceName}`,
        };
    }
    if (source.traffic_stale_at) {
        const detail = `上游软限未生效：绑定源「${sourceName}」用量数据已过期`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:traffic_stale source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:traffic_stale source=${sourceName}`,
        };
    }
    const upload = traffic.upload;
    const download = traffic.download;
    if ((upload === undefined && download === undefined)
        || (upload !== undefined && (!Number.isFinite(upload) || upload < 0))
        || (download !== undefined && (!Number.isFinite(download) || download < 0))) {
        const detail = `上游软限未生效：绑定源「${sourceName}」流量数据无效`;
        return {
            state: 'fail_open', detail, alerts: [detail],
            internalReason: `soft_limit_fail_open:traffic_invalid source=${sourceName}`,
            pullInternalReason: `soft_limit_fail_open:traffic_invalid source=${sourceName}`,
        };
    }
    const used = (upload ?? 0) + (download ?? 0);
    if (used >= limit) {
        return {
            state: 'blocked',
            detail: `上游用量已达软限（${sourceName}：${used}/${limit} bytes）`,
            internalReason: `upstream_quota_exceeded source=${sourceName}`,
            alerts: [],
        };
    }
    const alerts: string[] = [];
    let pullInternalReason: string | undefined;
    if (typeof traffic.expire === 'number' && Number.isFinite(traffic.expire) && traffic.expire > 0 && traffic.expire <= now) {
        const alert = `绑定源「${sourceName}」订阅已到期，仅告警不停发`;
        alerts.push(alert);
        pullInternalReason = `soft_limit_warning:subscription_expired source=${sourceName}`;
    }
    return { state: 'ok', detail: '', alerts, pullInternalReason };
}

export type OutputDerivedStatus = 'ok' | 'disabled' | 'quota_exceeded' | 'no_nodes' | 'prev_cache' | 'over_limit' | 'misconfigured' | 'unavailable';

export interface OutputPreflight {
    kind: 'blocked' | 'ready';
    status: OutputDerivedStatus;
    reason: string;
    detail: string;
    httpStatus: number;
    publicMsg: string;
    publicBody: string;
    internalReason: string;
    nodes: NormalizedNode[];
    nodeCount: number;
    snapshotPart: string;
    template: TemplateSpec | null;
    templatePart: string;
    cacheKey: string | null;
    pullQuotaLimit: number | null;
    alerts: string[];
    pullInternalReason?: string;
}

function blockedPreflight(input: {
    status: OutputDerivedStatus;
    reason: string;
    detail: string;
    httpStatus: number;
    publicMsg: string;
    publicBody: string;
    internalReason: string;
    nodeCount?: number;
    alerts?: string[];
}): OutputPreflight {
    return {
        kind: 'blocked',
        status: input.status,
        reason: input.reason,
        detail: input.detail,
        httpStatus: input.httpStatus,
        publicMsg: input.publicMsg,
        publicBody: input.publicBody,
        internalReason: input.internalReason,
        nodes: [],
        nodeCount: input.nodeCount ?? 0,
        snapshotPart: '',
        template: null,
        templatePart: '',
        cacheKey: null,
        pullQuotaLimit: null,
        alerts: input.alerts ?? [],
    };
}

export async function preflightOutput(db: D1DatabaseLike, output: Row, now = nowSeconds()): Promise<OutputPreflight> {
    if (Number(output.enabled) !== 1) {
        return blockedPreflight({
            status: 'disabled', reason: 'disabled', detail: '已停用', httpStatus: 403,
            publicMsg: 'Subscription disabled', publicBody: '403 subscription disabled', internalReason: 'disabled',
        });
    }
    let pullQuotaLimit: number | null = null;
    let alerts: string[] = [];
    let pullInternalReason: string | undefined;
    if (String(output.quota_mode) === 'pulls') {
        const limit = positiveSafeInteger(output.quota_limit);
        if (limit === null) {
            return blockedPreflight({
                status: 'misconfigured', reason: 'invalid_quota_limit',
                detail: '拉取限额无效（历史数据），请编辑出口重新设置',
                httpStatus: 503, publicMsg: 'Subscription is misconfigured',
                publicBody: '503 subscription misconfigured', internalReason: 'invalid_quota_limit',
            });
        }
        pullQuotaLimit = limit;
        const periodKey = periodKeyFor(String(output.quota_period ?? 'monthly'));
        const count = await quotaCount(db, Number(output.id), periodKey);
        if (count >= limit) {
            return blockedPreflight({
                status: 'quota_exceeded', reason: 'quota_exceeded',
                detail: `拉取次数已达上限 ${count}/${limit}`,
                httpStatus: 403, publicMsg: 'Subscription quota exceeded',
                publicBody: '403 subscription quota exceeded', internalReason: 'pull_quota_exceeded',
            });
        }
    } else if (String(output.quota_mode) === 'upstream') {
        const evaluation = await evaluateUpstreamQuota(db, output, now);
        if (evaluation.state === 'invalid_config') {
            return blockedPreflight({
                status: 'misconfigured', reason: 'invalid_quota_limit_bytes',
                detail: evaluation.detail, httpStatus: 503,
                publicMsg: 'Subscription is misconfigured',
                publicBody: '503 subscription misconfigured', internalReason: 'invalid_quota_limit_bytes',
            });
        }
        if (evaluation.state === 'blocked') {
            return blockedPreflight({
                status: 'quota_exceeded', reason: 'quota_exceeded', detail: evaluation.detail,
                httpStatus: 403, publicMsg: 'Subscription quota exceeded',
                publicBody: '403 subscription quota exceeded',
                internalReason: evaluation.internalReason ?? 'upstream_quota_exceeded',
            });
        }
        alerts = alerts.concat(evaluation.alerts);
        if (evaluation.pullInternalReason) {
            pullInternalReason = pullInternalReason
                ? `${pullInternalReason}; ${evaluation.pullInternalReason}`
                : evaluation.pullInternalReason;
        }
    }

    const { nodes, snapshotPart } = await loadSelectedNodesForOutput(db, output);
    if (nodes.length === 0) {
        return blockedPreflight({
            status: 'no_nodes', reason: 'no_nodes', detail: '无可用节点（来源停用或选择为空）',
            httpStatus: 503, publicMsg: 'No nodes available',
            publicBody: '503 no nodes available', internalReason: 'no_nodes',
            alerts,
        });
    }
    if (nodes.length > HANGAR_LIMITS.maxOutputNodes) {
        return blockedPreflight({
            status: 'over_limit', reason: 'over_limit',
            detail: `节点数 ${nodes.length} 超过上限 ${HANGAR_LIMITS.maxOutputNodes}`,
            httpStatus: 503, publicMsg: 'Subscription exceeds node limit',
            publicBody: '503 subscription exceeds node limit', internalReason: `output_node_limit_exceeded:${nodes.length}`,
            nodeCount: nodes.length, alerts,
        });
    }

    const format = String(output.format);
    let template: TemplateSpec | null = null;
    let templatePart = '';
    if (format !== 'v2ray') {
        const templateRow = output.policy_template_id ? await getTemplate(db, Number(output.policy_template_id)) : null;
        if (!templateRow) {
            return blockedPreflight({
                status: 'misconfigured', reason: 'missing_policy_template', detail: '策略模板缺失',
                httpStatus: 503, publicMsg: 'Subscription is misconfigured',
                publicBody: '503 subscription misconfigured', internalReason: 'missing_policy_template',
                nodeCount: nodes.length, alerts,
            });
        }
        template = templateSpecFromRow(templateRow);
        // Content fingerprint only (no version): renaming a template or
        // flipping the default must not churn every bound output's cache.
        templatePart = `${templateRow.id}:${template.base_preset}:${template.selected_rules_json ?? ''}:${template.group_by_country}:${template.auto_select}:${template.custom_rules_json}`;
    }
    const cacheKey = await sha256Hex(`${format}|${templatePart}|${String(output.selection_json ?? '{}')}|${snapshotPart}`);
    return {
        kind: 'ready',
        status: 'ok',
        reason: 'ok',
        detail: '正常',
        httpStatus: 200,
        publicMsg: '',
        publicBody: '',
        internalReason: '',
        nodes,
        nodeCount: nodes.length,
        snapshotPart,
        template,
        templatePart,
        cacheKey,
        pullQuotaLimit,
        alerts,
        pullInternalReason,
    };
}

export interface OutputCacheAssessment {
    cacheHit: boolean;
    hasCurrentBody: boolean;
    hasLastGood: boolean;
    currentBody: string | null;
    prevBody: string | null;
    lastGoodBody: string | null;
    renderingStale: boolean;
    renderingActive: boolean;
    inBackoff: boolean;
    backoffUntil: number;
    canAttemptRender: boolean;
    delivery: 'hit' | 'render' | 'prev' | 'none';
    deliveryReason: 'ok' | 'render_backoff' | 'render_pending';
    deliveryDetail: string;
}

export function assessOutputCache(output: Row, cacheKey: string, now: number, prevRow: Row | null): OutputCacheAssessment {
    const state = String(output.cache_state ?? 'dirty');
    const hasCurrentBody = typeof output.rendered_cache === 'string'
        ? output.rendered_cache.length > 0
        : Number(output.has_rendered_cache ?? 0) === 1;
    const currentBody = typeof output.rendered_cache === 'string' && output.rendered_cache.length > 0 ? output.rendered_cache : null;
    const prevBody = typeof prevRow?.rendered_cache === 'string' && prevRow.rendered_cache.length > 0 ? String(prevRow.rendered_cache) : null;
    const hasLastGood = hasCurrentBody || prevBody !== null;
    const lastGoodBody = currentBody ?? prevBody;
    const startedAt = Number(output.render_started_at ?? 0);
    const renderingStale = state === 'rendering' && (startedAt === 0 || now - startedAt > RENDER_LEASE_SECONDS);
    const renderingActive = state === 'rendering' && !renderingStale;
    const backoffUntil = Number(output.render_backoff_until ?? 0);
    const cacheHit = state === 'clean' && String(output.cache_key ?? '') === cacheKey && hasCurrentBody;
    if (cacheHit) {
        return {
            cacheHit, hasCurrentBody, hasLastGood, currentBody, prevBody, lastGoodBody, renderingStale, renderingActive,
            inBackoff: false, backoffUntil, canAttemptRender: false,
            delivery: 'hit', deliveryReason: 'ok', deliveryDetail: '正常',
        };
    }
    if (renderingStale) {
        return {
            cacheHit, hasCurrentBody, hasLastGood, currentBody, prevBody, lastGoodBody, renderingStale, renderingActive,
            inBackoff: true, backoffUntil, canAttemptRender: false,
            delivery: hasLastGood ? 'prev' : 'none',
            deliveryReason: hasLastGood ? 'ok' : 'render_backoff',
            deliveryDetail: hasLastGood ? '上次渲染超时，退避期间使用上次可用缓存' : '上次渲染超时，退避期间暂无可用缓存',
        };
    }
    const inBackoff = renderingActive || backoffUntil > now;
    if (!inBackoff) {
        return {
            cacheHit, hasCurrentBody, hasLastGood, currentBody, prevBody, lastGoodBody, renderingStale, renderingActive,
            inBackoff, backoffUntil, canAttemptRender: true,
            delivery: 'render', deliveryReason: 'ok', deliveryDetail: '缓存待更新，下次拉取将重新生成',
        };
    }
    if (hasLastGood) {
        return {
            cacheHit, hasCurrentBody, hasLastGood, currentBody, prevBody, lastGoodBody, renderingStale, renderingActive,
            inBackoff, backoffUntil, canAttemptRender: false,
            delivery: 'prev', deliveryReason: 'ok',
            deliveryDetail: renderingActive ? '渲染进行中，使用上次可用缓存' : '渲染退避中，使用上次可用缓存',
        };
    }
    return {
        cacheHit, hasCurrentBody, hasLastGood, currentBody, prevBody, lastGoodBody, renderingStale, renderingActive,
        inBackoff, backoffUntil, canAttemptRender: false,
        delivery: 'none',
        deliveryReason: renderingActive ? 'render_pending' : 'render_backoff',
        deliveryDetail: renderingActive ? '首次渲染进行中，尚无可用缓存' : '首次渲染失败，退避中且无可用缓存',
    };
}

export interface OutputDiagnosis {
    status: OutputDerivedStatus;
    reason: string;
    detail: string;
    nodeCount: number;
    alerts: string[];
    httpStatus: number;
    publicMsg: string;
    publicBody: string;
    internalReason: string;
}

export async function diagnoseOutput(db: D1DatabaseLike, output: Row, now = nowSeconds()): Promise<OutputDiagnosis> {
    const preflight = await preflightOutput(db, output, now);
    if (preflight.kind === 'blocked') {
        return {
            status: preflight.status,
            reason: preflight.reason,
            detail: preflight.detail,
            nodeCount: preflight.nodeCount,
            alerts: preflight.alerts,
            httpStatus: preflight.httpStatus,
            publicMsg: preflight.publicMsg,
            publicBody: preflight.publicBody,
            internalReason: preflight.internalReason,
        };
    }
    const prev = await getPrevCache(db, Number(output.id));
    const cache = assessOutputCache(output, preflight.cacheKey!, now, prev);
    if (cache.delivery === 'hit') {
        return {
            status: 'ok', reason: 'ok', detail: '正常', nodeCount: preflight.nodeCount,
            alerts: preflight.alerts, httpStatus: 200, publicMsg: '', publicBody: '', internalReason: '',
        };
    }
    if (cache.delivery === 'render' || cache.delivery === 'prev') {
        return {
            status: 'prev_cache', reason: 'ok', detail: cache.deliveryDetail,
            nodeCount: preflight.nodeCount, alerts: preflight.alerts,
            httpStatus: 200, publicMsg: '', publicBody: '', internalReason: '',
        };
    }
    return {
        status: 'unavailable', reason: cache.deliveryReason, detail: cache.deliveryDetail,
        nodeCount: preflight.nodeCount, alerts: preflight.alerts,
        httpStatus: 503, publicMsg: 'Subscription unavailable',
        publicBody: '503 subscription unavailable', internalReason: cache.deliveryReason,
    };
}

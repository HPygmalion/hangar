import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import { sha256Hex } from './crypto.js';
import {
    assessOutputCache, backoffSeconds, isSourceContentCurrent, MAX_PULL_ATTEMPTS, preflightOutput,
} from './delivery.js';
import { renderFromNodesAndTemplate } from './render.js';
import {
    claimRenderAndRotatePrev, getOutputByPrevTokenHash, getOutputByTokenHash, getPrevCache, getSource,
    nowSeconds, periodKeyFor, recordPull, recoverStaleRender, touchOutputLastPullCas,
    tryConsumeQuotaFenced, updateOutputRenderCas,
} from './store.js';
import type { D1DatabaseLike, OutputFormat, TrafficInfo } from './types.js';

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
    subscriptionName?: string;
    format?: OutputFormat;
}

function utf8ToBase64(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function formatExtension(format: OutputFormat): string {
    if (format === 'clash') return 'yaml';
    if (format === 'singbox') return 'json';
    if (format === 'surge') return 'conf';
    return 'txt';
}

export function buildSubscriptionNameHeaders(name: string | undefined, format: OutputFormat): Record<string, string> {
    const cleaned = String(name ?? '').replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
    if (!cleaned) return {};
    const ext = formatExtension(format);
    const ascii = cleaned.replace(/[^\x20-\x7E]/g, '').replace(/["\\;]/g, '').trim() || 'subscription';
    return {
        'Content-Disposition': `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(cleaned)}.${ext}`,
        'profile-title': `base64:${utf8ToBase64(cleaned)}`,
    };
}

function byteLength(text: string): number {
    return new TextEncoder().encode(text).byteLength;
}

export async function userinfoHeader(db: D1DatabaseLike, output: Record<string, unknown>): Promise<string | undefined> {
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
        // Never publish stale/unverifiable usage to clients: same freshness
        // rule as the upstream soft limit (stale flag or failed refresh).
        if (source.traffic_stale_at || String(source.last_status ?? '') === 'error') continue;
        if (Number(source.enabled) !== 1 || !isSourceContentCurrent(source)) continue;
        const parsed = JSON.parse(String(source.traffic_json)) as TrafficInfo;
        if (parsed.upload !== undefined || parsed.download !== undefined || parsed.total !== undefined) return format(parsed);
    }
    return undefined;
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
    const version = Number(output.version ?? 1);
    const format = String(output.format) as OutputFormat;
    const preflight = await preflightOutput(db, output, now);
    if (preflight.kind === 'blocked') {
        await recordPull(db, {
            outputId,
            status: preflight.httpStatus === 403 ? 'blocked' : 'error',
            internalReason: preflight.internalReason,
            publicMsg: preflight.publicMsg,
            ua: meta.ua,
            ip: meta.ip,
        });
        return textResult(preflight.httpStatus, preflight.publicBody, 'none');
    }

    const retryFresh = (): Promise<GatewayResult> | null => attempt < MAX_PULL_ATTEMPTS
        ? handleSubPullAttempt(db, token, meta, attempt + 1)
        : null;
    const prevRow = await getPrevCache(db, outputId);
    const cache = assessOutputCache(output, preflight.cacheKey!, now, prevRow);
    const seq = Number(output.render_seq ?? 0);
    let body: string | null = null;
    let cachePath = 'none';

    if (cache.cacheHit) {
        body = cache.currentBody;
        cachePath = 'hit';
    } else if (cache.renderingStale) {
        const failuresAfter = Number(output.render_failures ?? 0) + 1;
        const recovered = await recoverStaleRender(db, outputId, version, seq, now + backoffSeconds(failuresAfter));
        if (!recovered) {
            const retried = retryFresh();
            if (retried) return retried;
            await recordPull(db, { outputId, status: 'error', internalReason: 'render_claim_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription changed, retry', 'none');
        }
        const retried = retryFresh();
        if (retried) return retried;
        if (cache.lastGoodBody) {
            body = cache.lastGoodBody;
            cachePath = 'prev';
        } else {
            await recordPull(db, { outputId, status: 'error', internalReason: 'render_backoff', publicMsg: 'No cached subscription', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription unavailable', 'none');
        }
    } else if (cache.canAttemptRender) {
        const claim = await claimRenderAndRotatePrev(db, outputId, version, seq, now, preflight.cacheKey!);
        if (!claim) {
            const retried = retryFresh();
            if (retried) return retried;
            await recordPull(db, { outputId, status: 'error', internalReason: 'render_claim_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription changed, retry', 'none');
        }
        try {
            const renderTemplate = preflight.template ?? {
                base_preset: 'minimal', group_by_country: false, auto_select: false, custom_rules_json: '[]',
            };
            const rendered = await renderFromNodesAndTemplate(preflight.nodes, renderTemplate, format);
            const bytes = byteLength(rendered);
            if (bytes > HANGAR_LIMITS.maxRenderedCacheBytes) throw new Error('Rendered cache exceeds the size limit');
            const committed = await updateOutputRenderCas(db, outputId, {
                rendered_cache: rendered,
                cache_bytes: bytes,
                cache_key: preflight.cacheKey,
                cache_state: 'clean',
                cache_rendered_at: now,
                render_started_at: null,
                render_backoff_until: null,
                render_failures: 0,
            }, claim.renderSeq, version);
            if (!committed) {
                const retried = retryFresh();
                if (retried) return retried;
                await recordPull(db, { outputId, status: 'error', internalReason: 'render_cas_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
                return textResult(503, '503 subscription changed, retry', 'none');
            }
            body = rendered;
            cachePath = 'lazy';
        } catch (error) {
            const failuresAfter = claim.renderFailures + 1;
            const failed = await updateOutputRenderCas(db, outputId, {
                cache_state: 'dirty',
                render_backoff_until: now + backoffSeconds(failuresAfter),
                render_started_at: null,
                render_failures: failuresAfter,
            }, claim.renderSeq, version);
            if (!failed) {
                const retried = retryFresh();
                if (retried) return retried;
                await recordPull(db, { outputId, status: 'error', internalReason: 'render_cas_conflict', publicMsg: 'Subscription changed during render', ua: meta.ua, ip: meta.ip });
                return textResult(503, '503 subscription changed, retry', 'none');
            }
            body = cache.lastGoodBody;
            cachePath = body ? 'prev' : 'none';
            if (!body) {
                await recordPull(db, {
                    outputId, status: 'error',
                    internalReason: error instanceof Error ? error.message.slice(0, 300) : 'render_failed',
                    publicMsg: 'Subscription render failed', ua: meta.ua, ip: meta.ip,
                });
                return textResult(503, '503 subscription unavailable', 'none');
            }
        }
    } else {
        body = cache.lastGoodBody;
        cachePath = body ? 'prev' : 'none';
        if (!body) {
            await recordPull(db, {
                outputId, status: 'error', internalReason: cache.deliveryReason,
                publicMsg: 'No cached subscription', ua: meta.ua, ip: meta.ip,
            });
            return textResult(503, '503 subscription unavailable', 'none');
        }
    }

    if (!body) {
        await recordPull(db, { outputId, status: 'error', internalReason: 'no_cache', publicMsg: 'No cached subscription', ua: meta.ua, ip: meta.ip });
        return textResult(503, '503 subscription unavailable', 'none');
    }

    const userinfo = await userinfoHeader(db, output).catch(() => undefined);
    const periodKey = periodKeyFor(String(output.quota_period ?? 'monthly'));
    if (String(output.quota_mode) === 'pulls') {
        const limit = preflight.pullQuotaLimit;
        if (!limit) {
            await recordPull(db, { outputId, status: 'error', internalReason: 'invalid_quota_limit', publicMsg: 'Subscription is misconfigured', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription misconfigured', 'none');
        }
        const consumed = await tryConsumeQuotaFenced(db, outputId, periodKey, limit, version, tokenHash);
        if (consumed === 'conflict') {
            const retried = retryFresh();
            if (retried) return retried;
            await recordPull(db, { outputId, status: 'error', internalReason: 'pull_config_changed', publicMsg: 'Subscription changed during pull', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription changed, retry', 'none');
        }
        if (consumed === 'exhausted') {
            await recordPull(db, { outputId, status: 'blocked', internalReason: 'pull_quota_exceeded_race', publicMsg: 'Subscription quota exceeded', ua: meta.ua, ip: meta.ip });
            return textResult(403, '403 subscription quota exceeded', 'none');
        }
        try { await touchOutputLastPullCas(db, outputId, version, tokenHash, now); } catch { /* quota already consumed; last_pull_at is non-critical */ }
    } else {
        const touched = await touchOutputLastPullCas(db, outputId, version, tokenHash, now);
        if (!touched) {
            const retried = retryFresh();
            if (retried) return retried;
            await recordPull(db, { outputId, status: 'error', internalReason: 'pull_config_changed', publicMsg: 'Subscription changed during pull', ua: meta.ua, ip: meta.ip });
            return textResult(503, '503 subscription changed, retry', 'none');
        }
    }

    try {
        await recordPull(db, {
            outputId, status: 'ok', cachePath, bytes: byteLength(body),
            internalReason: preflight.pullInternalReason ?? null, ua: meta.ua, ip: meta.ip,
        });
    } catch { /* quota already consumed; delivery must not depend on logging */ }
    const contentType = format === 'clash' ? 'text/yaml; charset=utf-8'
        : format === 'singbox' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
    const subscriptionName = String(output.name ?? '').trim() || undefined;
    return { status: 200, body, contentType, cachePath, subscriptionUserinfo: userinfo, subscriptionName, format };
}

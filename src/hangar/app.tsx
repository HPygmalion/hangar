/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { CryptoBox, hmacHex, randomToken, sha256Hex, timingSafeEqual } from './crypto.js';
import { handleSubPull, userinfoHeader } from './gateway.js';
import { refreshSource, acceptPendingSource, discardPendingSource, rebuildSnapshotFieldsFromRaw, rebuildSnapshotFromCurrentContent, runScheduledRefresh, ConflictError, RefreshError } from './refresh.js';
import { renderFromNodesAndTemplate, renderWithStats, parseClashGroups, parseSingboxGroups, parseSurgeGroups } from './render.js';
import {
    assessOutputCache, buildPinMeta, deriveSourceState, diagnoseOutput, filterNodesForSelection, isSourceContentCurrent, loadNodesForSelection, parseOutputSelection,
    positiveSafeInteger, preflightOutput, selectionSourceIds, stalePinDetails,
    type OutputDerivedStatus, type OutputDiagnosis, type OutputPinMeta, type OutputSelection, type TemplateSpec,
} from './delivery.js';
import { safeFetchText } from './safeFetch.js';
import { applyOperators, validateOperators } from './operators.js';
import { normalizeProxies } from './intake.js';
import { parseCustomRules } from '../config/customRules.js';
import { getRuleCatalog, isKnownPreset, parseSelectedRules } from '../config/rules.js';
import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import {
    applyMigrations, cleanupPulls, createOutput, createSourceRow, createTemplate, deleteOutput, deleteTemplate,
    deleteSourceAndInvalidateOutputs, ensureSeedTemplates, getOutputById, getPrevCache, getSource, getTemplate, listOutputs, listPulls, listSources, listTemplates,
    getAppSettings, nowSeconds, recordRotatedTokenHistory, reserveLoginAttempt, resetLoginFailures, setAppSettings,
    saveSourceOperatorsAndClaim, templateReferenceCount, updateSource, updateTemplate, type Row,
    updateOutputCas, updateOutputPinMetaCas, updateSourceAndInvalidateOutputs,
} from './store.js';
import { CLIENT_SCRIPT, CountryBadge, HangarLogo, Shell } from './ui.js';
import type { D1DatabaseLike, HangarEnv, HangarSourceOperator, NormalizedNode, OutputFormat } from './types.js';

type AppEnv = { Bindings: HangarEnv };

const SESSION_COOKIE = 'hangar_session';
const SESSION_TTL_SECONDS = 7 * 24 * 3600;
const LOGIN_WINDOW_SECONDS = 600;
const LOGIN_MAX_FAILURES = 10;

function secretsReady(env: HangarEnv): boolean {
    return Boolean(env.DB && env.ADMIN_PASSWORD && env.SESSION_SECRET && env.ENCRYPTION_KEY);
}

function cryptoBox(env: HangarEnv): CryptoBox {
    return new CryptoBox(String(env.ENCRYPTION_KEY), env.ENCRYPTION_KEY_PREV ?? null);
}

async function sessionValue(env: HangarEnv, now: number): Promise<string> {
    const fingerprint = await sha256Hex(String(env.ADMIN_PASSWORD));
    const exp = now + SESSION_TTL_SECONDS;
    const sig = await hmacHex(String(env.SESSION_SECRET), `hangar-admin:${exp}:${fingerprint}`);
    return `${exp}.${sig}`;
}

async function isAuthenticated(c: Context<AppEnv>): Promise<boolean> {
    const env = c.env as HangarEnv;
    if (!secretsReady(env)) return false;
    const cookie = getCookie(c.req.header('cookie') ?? '', SESSION_COOKIE);
    if (!cookie) return false;
    const [expPart, sig] = cookie.split('.');
    const exp = Number(expPart);
    if (!expPart || !sig || !Number.isFinite(exp) || exp <= nowSeconds()) return false;
    const fingerprint = await sha256Hex(String(env.ADMIN_PASSWORD));
    const expected = await hmacHex(String(env.SESSION_SECRET), `hangar-admin:${exp}:${fingerprint}`);
    return timingSafeEqual(sig, expected);
}

function getCookie(header: string, name: string): string | null {
    for (const part of header.split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === name) return decodeURIComponent(rest.join('='));
    }
    return null;
}

function jsonError(c: Context<AppEnv>, status: number, error: string, extra: Record<string, unknown> = {}): Response {
    return c.json({ error, ...extra }, status as never);
}

async function readJson<T>(c: Context<AppEnv>): Promise<T> {
    const text = await c.req.text();
    if (!text.trim()) return {} as T;
    return JSON.parse(text) as T;
}

function dailyBudget(sources: Row[]): number {
    return sources.reduce((sum, s) => {
        const minutes = Number(s.refresh_minutes ?? 0);
        return Number(s.enabled) === 1 && minutes > 0 ? sum + 1440 / minutes : sum;
    }, 0);
}

async function validatePinnedUserinfoSource(
    db: D1DatabaseLike,
    mode: string,
    sourceId: number | null,
    selectedSourceIds: number[]
): Promise<string | null> {
    if (mode !== 'pinned') return null;
    if (!sourceId) return 'Pinned userinfo requires an enabled airport source';
    if (!selectedSourceIds.includes(sourceId)) return 'Pinned userinfo source must be one of the selected sources';
    const bound = await getSource(db, sourceId, true);
    if (!bound || Number(bound.enabled) !== 1 || String(bound.kind) !== 'airport') {
        return 'Pinned userinfo source must be an enabled airport source';
    }
    return null;
}

function canonicalSelectionKey(selection: OutputSelection): string {
    const mode = selection.mode ?? 'all';
    const payload: Record<string, unknown> = {
        sources: [...new Set(selectionSourceIds(selection))].sort((a, b) => a - b),
        mode,
    };
    if (mode === 'pins') payload.pins = [...new Set(Array.isArray(selection.pins) ? selection.pins : [])].sort();
    if (mode === 'filter') {
        payload.keyword = selection.keyword ?? '';
        payload.excludeKeyword = selection.excludeKeyword ?? '';
    }
    return JSON.stringify(payload);
}

async function loadRawNodesForSources(db: D1DatabaseLike, sourceIds: number[]): Promise<NormalizedNode[]> {
    const nodes: NormalizedNode[] = [];
    for (const sourceId of new Set(sourceIds)) {
        const source = await getSource(db, sourceId, true);
        if (!source?.raw_nodes_json) continue;
        try {
            const parsed = JSON.parse(String(source.raw_nodes_json)) as NormalizedNode[];
            if (Array.isArray(parsed)) nodes.push(...parsed);
        } catch { /* ignore broken legacy raw snapshot */ }
    }
    return nodes;
}

async function loadRawNameMapForSources(db: D1DatabaseLike, sourceIds: number[]): Promise<Map<string, string>> {
    const rawNames = new Map<string, string>();
    for (const sourceId of new Set(sourceIds)) {
        const source = await getSource(db, sourceId, true);
        if (!source?.raw_nodes_json) continue;
        try {
            const parsed = JSON.parse(String(source.raw_nodes_json)) as NormalizedNode[];
            if (!Array.isArray(parsed)) continue;
            for (const node of parsed) if (node?.nodeKey && !rawNames.has(node.nodeKey)) rawNames.set(node.nodeKey, node.name);
        } catch { /* ignore broken legacy raw snapshot */ }
    }
    return rawNames;
}

function pinMetaFromNode(node: NormalizedNode): OutputPinMeta {
    const rawName = typeof node.proxy?.tag === 'string' && node.proxy.tag ? node.proxy.tag : node.name;
    return {
        name: rawName,
        country: node.country,
        proto: String(node.proxy.type ?? ''),
        matchIndex: node.matchIndex,
    };
}

async function recoverOutputPinMeta(db: D1DatabaseLike, output: Row): Promise<OutputSelection> {
    const selection = parseOutputSelection(output.selection_json);
    if (selection.mode !== 'pins' || !Array.isArray(selection.pins) || selection.pins.length === 0) return selection;
    const existing = selection.pinMeta ?? {};
    const rawByKey = new Map<string, OutputPinMeta>();
    const processedByKey = new Map<string, OutputPinMeta>();
    for (const source of await listSources(db)) {
        const full = await getSource(db, Number(source.id), true);
        if (!full) continue;
        for (const [column, target] of [['raw_nodes_json', rawByKey], ['nodes_json', processedByKey]] as const) {
            if (!full[column]) continue;
            try {
                const nodes = JSON.parse(String(full[column])) as NormalizedNode[];
                if (!Array.isArray(nodes)) continue;
                for (const node of nodes) {
                    if (node?.nodeKey && !target.has(node.nodeKey)) target.set(node.nodeKey, pinMetaFromNode(node));
                }
            } catch { /* ignore */ }
        }
    }
    const mergedMeta: Record<string, OutputPinMeta> = { ...existing };
    let changed = false;
    for (const pin of [...new Set(selection.pins)]) {
        const meta = rawByKey.get(pin) ?? processedByKey.get(pin);
        if (!meta) continue;
        const prior = mergedMeta[pin];
        if (!prior || prior.name !== meta.name || prior.proto !== meta.proto
            || prior.matchIndex !== meta.matchIndex || prior.country !== meta.country) {
            mergedMeta[pin] = meta;
            changed = true;
        }
    }
    if (!changed) return selection;
    const merged: OutputSelection = { ...selection, pinMeta: mergedMeta };
    const originalSelectionJson = String(output.selection_json ?? '{}');
    const originalVersion = Number(output.version ?? 0);
    let written = false;
    try {
        written = await updateOutputPinMetaCas(db, Number(output.id), originalVersion, originalSelectionJson, JSON.stringify(merged));
    } catch { written = false; }
    if (written) return merged;
    const latest = await getOutputById(db, Number(output.id));
    if (latest) {
        Object.assign(output, latest);
        return parseOutputSelection(latest.selection_json);
    }
    return selection;
}

export type { OutputDerivedStatus } from './delivery.js';

export async function deriveOutputStatus(db: D1DatabaseLike, output: Row): Promise<OutputDiagnosis> {
    return diagnoseOutput(db, output);
}

export function createHangarApp(deps: { fetchText?: typeof safeFetchText } = {}) {
    const app = new Hono<AppEnv>();

    app.use('*', async (c, next) => {
        const env = c.env as HangarEnv;
        const path = c.req.path;
        const isAdminApi = path.startsWith('/admin/api/');
        const isAdminPage = path === '/admin' || path.startsWith('/admin/');
        const isLogin = path === '/login';
        if (!secretsReady(env) && (isAdminPage || isLogin || isAdminApi)) {
            if (isAdminApi) return jsonError(c, 401, 'Hangar is not configured');
            return c.html('<!doctype html><title>Hangar</title><body style="font-family:sans-serif;padding:40px"><h1>404</h1><p>Not found</p></body>', 404);
        }
        if (isAdminApi && path !== '/admin/api/session') {
            if (!(await isAuthenticated(c))) return jsonError(c, 401, 'Unauthorized');
        }
        if (isAdminPage && !path.startsWith('/admin/api/') && !(await isAuthenticated(c))) {
            return c.redirect('/login');
        }
        await next();
    });

    app.get('/', (c) => c.html(
        <html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Hangar</title><link rel="icon" href="/favicon.svg" /><link rel="stylesheet" href="/hangar.css" /></head>
            <body style="margin:0;background:#ECEEEF;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#1A2127">
                <main style="max-width:760px;margin:12vh auto;padding:0 20px;text-align:center">
                    <div style="display:flex;justify-content:center"><HangarLogo /></div>
                    <h1 style="font-size:40px;margin:14px 0 8px">Hangar</h1>
                    <p style="color:#56616A;font-size:17px">多个机场和自建节点，汇成你自己的订阅链接。</p>
                    <p style="margin-top:26px"><a href="/login" style="display:inline-block;background:#F8C800;color:#1A2127;font-weight:700;padding:11px 22px;border-radius:8px;text-decoration:none">进入管理台</a></p>
                    <p style="color:#56616A;font-size:12px;margin-top:36px">MIT 许可 · 基于 Sublink Worker 构建</p>
                </main>
            </body></html>
    ));

    app.get('/hangar.css', (c) => new Response('', { headers: { 'content-type': 'text/css' } }));

    app.get('/login', (c) => c.html(
        <Shell title="登录" active="" bare>
            <div class="auth-split">
                <section class="auth-visual" aria-hidden="true">
                    <svg viewBox="0 0 800 900" preserveAspectRatio="xMidYMax slice">
                        <path d="M110 900V560C110 380 240 260 400 260s290 120 290 300v340" fill="none" stroke="#4A545B" stroke-width="64"></path>
                        <path d="M400 900V470" stroke="#F8C800" stroke-width="16"></path>
                        <path d="M400 900C400 760 250 760 250 620V560M400 900C400 760 550 760 550 620V560" fill="none" stroke="#F8C800" stroke-width="8"></path>
                    </svg>
                    <p>多个机场和自建节点，汇成你自己的订阅链接。</p>
                </section>
                <section class="auth-form">
                <div class="auth-card">
                <div class="card">
                    <div class="row" style="align-items:center"><HangarLogo /><h1 style="margin:0;font-size:22px">Hangar</h1></div>
                    <p class="sub">单管理员订阅控制台</p>
                    <label>管理员密码</label>
                    <input id="pw" type="password" autocomplete="current-password" />
                    <p id="msg" class="err"></p>
                    <button class="btn" id="loginBtn" style="width:100%">登录</button>
                    <p class="sub" style="font-size:12px;margin-top:14px">忘记密码时，在 Cloudflare 里重新设置 ADMIN_PASSWORD。</p>
                </div>
                </div>
                </section>
            </div>
            <script dangerouslySetInnerHTML={{ __html: `const go=async()=>{try{const r=await fetch('/admin/api/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('pw').value})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'登录失败');location.href='/admin'}catch(e){document.getElementById('msg').textContent=e.message}};document.getElementById('loginBtn').onclick=go;document.getElementById('pw').addEventListener('keydown',e=>{if(e.key==='Enter')go()})`}} />
        </Shell>
    ));

    app.post('/admin/api/session', async (c) => {
        const env = c.env as HangarEnv;
        if (!secretsReady(env)) return jsonError(c, 401, 'Hangar is not configured');
        const origin = c.req.header('origin');
        if (!origin) return jsonError(c, 403, 'Missing Origin header');
        try {
            const originUrl = new URL(origin);
            const requestUrl = new URL(c.req.url);
            if (originUrl.protocol !== requestUrl.protocol || originUrl.host !== requestUrl.host) {
                return jsonError(c, 403, 'Cross-origin login is not allowed');
            }
        } catch { return jsonError(c, 403, 'Invalid origin'); }
        const db = env.DB!;
        const ip = c.req.header('CF-Connecting-IP') ?? c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ?? 'unknown';
        const ipHash = (await sha256Hex(ip)).slice(0, 32);
        const now = nowSeconds();
        const windowStart = Math.floor(now / LOGIN_WINDOW_SECONDS) * LOGIN_WINDOW_SECONDS;
        const attempt = await reserveLoginAttempt(db, ipHash, windowStart, LOGIN_MAX_FAILURES);
        if (attempt === null) {
            return jsonError(c, 429, 'Too many failed login attempts, try again later');
        }
        let body: { password?: string };
        try { body = await readJson<{ password?: string }>(c); } catch { return jsonError(c, 400, 'Invalid JSON body'); }
        const candidateHash = await sha256Hex(String(body.password ?? ''));
        const expectedHash = await sha256Hex(String(env.ADMIN_PASSWORD));
        if (!timingSafeEqual(candidateHash, expectedHash)) {
            return jsonError(c, 401, 'Invalid password');
        }
        await resetLoginFailures(db, ipHash);
        const value = await sessionValue(env, now);
        const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
        c.header('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/admin${secure}; Max-Age=${SESSION_TTL_SECONDS}`);
        return c.json({ authenticated: true });
    });

    app.get('/admin/api/session', async (c) => c.json({ authenticated: await isAuthenticated(c) }));
    app.delete('/admin/api/session', (c) => {
        c.header('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=0`);
        return c.json({ authenticated: false });
    });

    // ---------- pages ----------
    app.get('/admin', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const outputs = await listOutputs(db);
        const pulls = await listPulls(db, undefined, 5);
        const statuses = new Map<number, Awaited<ReturnType<typeof deriveOutputStatus>>>();
        for (const output of outputs) statuses.set(Number(output.id), await deriveOutputStatus(db, output));
        const pending = sources.filter(s => s.status === 'pending_review');
        const stopped = outputs.filter(o => ['disabled', 'quota_exceeded', 'no_nodes', 'over_limit', 'misconfigured', 'unavailable'].includes(statuses.get(Number(o.id))?.status ?? 'ok'));
        const stale = sources.filter(s => s.traffic_stale_at);
        const totalNodes = sources.reduce((sum, s) => Number(s.enabled) === 1 && isSourceContentCurrent(s) ? sum + Number(s.node_count ?? 0) : sum, 0);
        const budget = dailyBudget(sources);
        const fullSources = new Map<number, Row>();
        for (const source of sources) {
            const full = await getSource(db, Number(source.id), true);
            if (full) fullSources.set(Number(source.id), full);
        }
        const contributions = new Map<number, Array<{ sourceId: number; count: number }>>();
        for (const output of outputs) {
            const selection = parseOutputSelection(output.selection_json);
            const entries: Array<{ sourceId: number; count: number }> = [];
            for (const sourceId of new Set(selectionSourceIds(selection))) {
                const source = fullSources.get(sourceId);
                if (!source || Number(source.enabled) !== 1 || !isSourceContentCurrent(source) || !source.nodes_json) continue;
                let nodes: NormalizedNode[];
                try {
                    nodes = JSON.parse(String(source.nodes_json)) as NormalizedNode[];
                } catch {
                    continue;
                }
                const count = filterNodesForSelection(nodes, selection).length;
                if (count > 0) entries.push({ sourceId, count });
            }
            contributions.set(Number(output.id), entries);
        }
        return c.html(await renderOverview(c, { sources, outputs, pulls, pending, stopped, stale, totalNodes, budget, statuses, contributions }));
    });

    app.get('/admin/sources', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        return c.html(renderSourcesPage(sources, dailyBudget(sources)));
    });

    app.get('/admin/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const source = await getSource(db, id, true);
        if (!source) return c.html(<Shell title="订阅源不存在" active="sources"><h1>订阅源不存在</h1><p><a href="/admin/sources">返回订阅源</a></p></Shell>, 404);
        return c.html(renderSourceDetailPage(source));
    });

    app.get('/admin/templates', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const templates = await listTemplates(db);
        return c.html(renderTemplatesPage(templates));
    });

    app.get('/admin/outputs', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const outputs = await listOutputs(db);
        const sources = await listSources(db);
        const statuses = new Map<number, Awaited<ReturnType<typeof deriveOutputStatus>>>();
        for (const output of outputs) statuses.set(Number(output.id), await deriveOutputStatus(db, output));
        return c.html(renderOutputsPage(outputs, statuses, sources));
    });

    app.get('/admin/outputs/new', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const templates = await listTemplates(db);
        return c.html(renderNewOutputPage(sources, templates));
    });

    app.get('/admin/outputs/:id/edit', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return c.html(<Shell title="出口不存在" active="outputs"><h1>出口不存在</h1><p><a href="/admin/outputs">返回订阅出口</a></p></Shell>, 404);
        const recoveredSelection = await recoverOutputPinMeta(db, output);
        output.selection_json = JSON.stringify(recoveredSelection);
        const sources = await listSources(db);
        const templates = await listTemplates(db);
        const allNodes: Array<{ sourceId: number; sourceName: string; name: string; rawName: string; country: string; nodeKey: string; proto: string; matchIndex: string }> = [];
        const enabledRebindNodes: Array<NormalizedNode & { rawName?: string; sourceId: number }> = [];
        for (const source of sources) {
            if (Number(source.enabled) !== 1) continue;
            if (!isSourceContentCurrent(source)) continue;
            const full = await getSource(db, Number(source.id), true);
            const nodes = full?.nodes_json ? JSON.parse(String(full.nodes_json)) as NormalizedNode[] : [];
            const rawNames = new Map<string, string>();
            if (full?.raw_nodes_json) {
                try {
                    const rawNodes = JSON.parse(String(full.raw_nodes_json)) as NormalizedNode[];
                    if (Array.isArray(rawNodes)) for (const node of rawNodes) if (node?.nodeKey) rawNames.set(node.nodeKey, node.name);
                } catch { /* ignore broken raw snapshot */ }
            }
            for (const node of nodes) {
                const rawName = rawNames.get(node.nodeKey)
                    ?? (typeof node.proxy?.tag === 'string' && node.proxy.tag ? node.proxy.tag : node.name);
                allNodes.push({ sourceId: Number(source.id), sourceName: String(source.name), name: node.name, rawName, country: node.country, nodeKey: node.nodeKey, proto: String(node.proxy.type ?? ''), matchIndex: node.matchIndex });
                enabledRebindNodes.push({ ...node, rawName, sourceId: Number(source.id) });
            }
        }
        const rebindNodes = recoveredSelection.mode === 'pins' ? enabledRebindNodes : [];
        return c.html(renderOutputEditPage(output, sources, templates, allNodes, rebindNodes));
    });

    app.get('/admin/pulls', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const filter = c.req.query('status') ?? 'all';
        const pulls = await listPulls(db, undefined, 200, filter !== 'all' ? filter : undefined);
        return c.html(renderPullsPage(pulls, filter));
    });

    // ---------- sources API ----------
    app.get('/admin/api/overview', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const outputs = await listOutputs(db);
        let stoppedOutputs = 0;
        let outputAlerts = 0;
        for (const output of outputs) {
            const derived = await deriveOutputStatus(db, output);
            if (['disabled', 'quota_exceeded', 'no_nodes', 'over_limit', 'misconfigured', 'unavailable'].includes(derived.status)) stoppedOutputs += 1;
            if (derived.alerts.length > 0) outputAlerts += 1;
        }
        const healthySources = sources.filter(src => deriveSourceState(src) === 'ok').length;
        return c.json({
            sources: sources.length,
            healthySources,
            outputs: outputs.length,
            pendingReview: sources.filter(s => s.status === 'pending_review').length,
            stoppedOutputs,
            outputAlerts,
            staleTraffic: sources.filter(s => s.traffic_stale_at).length,
            dailyBudget: Math.round(dailyBudget(sources) * 10) / 10,
            dailyBudgetLimit: 24,
        });
    });

    app.get('/admin/api/sources', async (c) => c.json({ sources: await listSources((c.env as HangarEnv).DB!) }));

    app.post('/admin/api/sources', async (c) => {
        const env = c.env as HangarEnv;
        const db = env.DB!;
        let body: { name?: string; kind?: string; payload?: string; refreshMinutes?: number; operators?: HangarSourceOperator[] };
        try { body = await readJson<typeof body>(c); } catch { return jsonError(c, 400, 'Invalid JSON body'); }
        const kind = body.kind === 'self' ? 'self' : 'airport';
        const name = String(body.name ?? '').trim();
        const payload = String(body.payload ?? '').trim();
        if (!name || !payload) return jsonError(c, 400, 'name and payload are required');
        let operators: HangarSourceOperator[];
        try { operators = validateOperators(body.operators ?? []); } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        const refreshMinutes = body.refreshMinutes === undefined ? (kind === 'airport' ? 360 : 0) : Math.max(0, Math.floor(Number(body.refreshMinutes) || 0));
        const id = await createSourceRow(db, { name, kind, refreshMinutes });
        const box = cryptoBox(env);
        const payloadEnc = await box.encrypt(payload, `source:${id}:${kind}`);
        await updateSource(db, id, {
            payload_enc: payloadEnc,
            ops_json: JSON.stringify(operators),
            status: 'idle',
        });
        let refresh: { status: string; nodeCount?: number; error?: string } = { status: 'skipped' };
        try {
            const result = await refreshSource(db, box, id, { manual: true, fetchText: deps.fetchText });
            refresh = { status: result.status, nodeCount: result.nodeCount };
            if (result.status === 'pending_review') refresh = { status: 'pending_review', nodeCount: result.nodeCount };
        } catch (error) {
            refresh = { status: 'error', error: error instanceof Error ? error.message : 'refresh failed' };
        }
        const source = await getSource(db, id);
        const budget = dailyBudget(await listSources(db));
        return c.json({ source, refresh, dailyBudget: Math.round(budget * 10) / 10, overBudget: budget > 24 }, 201 as never);
    });

    app.get('/admin/api/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const source = await getSource(db, Number(c.req.param('id')), true);
        if (!source) return jsonError(c, 404, 'Source not found');
        const { payload_enc, raw_nodes_json, nodes_json, pending_raw_nodes_json, pending_nodes_json, mutation_token, ...safe } = source as Row & {
            payload_enc?: string; raw_nodes_json?: string; nodes_json?: string; pending_raw_nodes_json?: string; pending_nodes_json?: string;
            mutation_token?: string;
        };
        void payload_enc; void raw_nodes_json; void nodes_json; void pending_raw_nodes_json; void pending_nodes_json; void mutation_token;
        const nodes = source.nodes_json ? (JSON.parse(String(source.nodes_json)) as NormalizedNode[]).map(n => ({ name: n.name, country: n.country, nodeKey: n.nodeKey, proto: String(n.proxy.type ?? '') })) : [];
        return c.json({ source: safe, nodes });
    });

    app.post('/admin/api/sources/:id/operators/preview', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ operators?: HangarSourceOperator[] }>(c).catch(() => null);
        if (!body || !Array.isArray(body.operators)) return jsonError(c, 400, 'operators array is required');
        let operators: HangarSourceOperator[];
        try { operators = validateOperators(body.operators); } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        const source = await getSource(db, id, true);
        if (!source) return jsonError(c, 404, 'Source not found');
        let rawJson = source.raw_nodes_json ? String(source.raw_nodes_json) : null;
        if (!rawJson) {
            let storedOps: unknown[] = [];
            try {
                const parsed = JSON.parse(String(source.ops_json ?? '[]'));
                if (Array.isArray(parsed)) storedOps = parsed;
            } catch { storedOps = []; }
            if (storedOps.length === 0 && source.nodes_json) rawJson = String(source.nodes_json);
        }
        if (!rawJson) return jsonError(c, 409, '请先刷新该源以准备原始节点预览');
        let rawNodes: NormalizedNode[];
        try {
            rawNodes = JSON.parse(rawJson) as NormalizedNode[];
        } catch {
            return jsonError(c, 409, '原始节点快照损坏，请刷新该源');
        }
        let processed: NormalizedNode[];
        try {
            processed = applyOperators(rawNodes, operators);
        } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        if (processed.length > HANGAR_LIMITS.maxSourceNodes) {
            return jsonError(c, 400, `处理结果超过 ${HANGAR_LIMITS.maxSourceNodes} 个节点上限`, { count: processed.length });
        }
        const rawEntries = rawNodes.map(node => ({ node, used: false }));
        const keptRows: Array<{ raw: string; name: string | null; keep: boolean }> = [];
        for (const node of processed) {
            const match = rawEntries.find(entry => !entry.used && entry.node.nodeKey === node.nodeKey);
            if (match) match.used = true;
            keptRows.push({ raw: match?.node.name ?? node.name, name: node.name, keep: true });
        }
        const droppedRows = rawEntries.filter(entry => !entry.used)
            .map(entry => ({ raw: entry.node.name, name: null, keep: false }));
        const rows = [...keptRows, ...droppedRows];
        const keptCount = rows.filter(row => row.keep).length;
        const renamedCount = rows.filter(row => row.keep && row.name !== row.raw).length;
        return c.json({
            rows,
            rawCount: rawNodes.length,
            keptCount,
            droppedCount: rawNodes.length - keptCount,
            renamedCount,
        });
    });

    app.put('/admin/api/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ version?: number; name?: string; enabled?: boolean; refreshMinutes?: number; payload?: string }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const existing = await getSource(db, id, true);
        if (!existing) return jsonError(c, 404, 'Source not found');
        const expectedVersion = Number(body.version);
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
            return jsonError(c, 400, 'version is required');
        }
        if (expectedVersion !== Number(existing.version ?? 1)) {
            return jsonError(c, 409, 'Source changed elsewhere, reload before saving');
        }
        const enabledChanged = body.enabled !== undefined && (body.enabled ? 1 : 0) !== Number(existing.enabled);
        const fields: Record<string, unknown> = {};
        if (body.name !== undefined) fields.name = String(body.name).trim();
        if (body.enabled !== undefined) fields.enabled = body.enabled ? 1 : 0;
        if (body.refreshMinutes !== undefined) {
            const minutes = Math.max(0, Math.floor(Number(body.refreshMinutes) || 0));
            fields.refresh_minutes = minutes;
            if (minutes !== Number(existing.refresh_minutes ?? 0)) {
                fields.next_due_at = minutes > 0 ? nowSeconds() + minutes * 60 : null;
            }
        }
        const trimmedPayload = body.payload !== undefined ? String(body.payload).trim() : '';
        const payloadProvided = Boolean(trimmedPayload);
        const nextContentVersion = payloadProvided ? Number(existing.content_version ?? 1) + 1 : Number(existing.content_version ?? 1);
        if (payloadProvided) {
            fields.payload_enc = await cryptoBox(c.env as HangarEnv).encrypt(trimmedPayload, `source:${id}:${String(existing.kind)}`);
            fields.content_version = nextContentVersion;
        }
        const enabling = Number(existing.enabled) !== 1 && body.enabled === true;
        let expectedOpsGuard: number | undefined;
        if (enabling && existing.status !== 'pending_review') {
            const opsVersion = Number(existing.ops_version ?? 1);
            const contentVersion = nextContentVersion;
            const snapshotContentVersion = Number(existing.snapshot_content_version ?? contentVersion);
            const opsJson = String(existing.ops_json ?? '[]').trim();
            const hasOps = opsJson !== '' && opsJson !== '[]';
            const rebuildOptions = payloadProvided ? { payloadText: trimmedPayload, contentVersion } : undefined;
            let rebuilt: Awaited<ReturnType<typeof rebuildSnapshotFieldsFromRaw>> | null = null;
            if (payloadProvided || snapshotContentVersion !== contentVersion) {
                rebuilt = await rebuildSnapshotFromCurrentContent(existing, cryptoBox(c.env as HangarEnv), deps.fetchText, rebuildOptions);
            } else if (existing.raw_nodes_json) {
                rebuilt = await rebuildSnapshotFieldsFromRaw(existing);
            } else if (hasOps || Number(existing.snapshot_ops_version ?? opsVersion) !== opsVersion) {
                rebuilt = await rebuildSnapshotFromCurrentContent(existing, cryptoBox(c.env as HangarEnv), deps.fetchText, rebuildOptions);
            }
            if (rebuilt) {
                if ('message' in rebuilt) return jsonError(c, 409, rebuilt.message);
                Object.assign(fields, rebuilt.fields);
                expectedOpsGuard = opsVersion;
            }
        }
        const updated = await updateSourceAndInvalidateOutputs(db, id, expectedVersion, fields, enabledChanged || payloadProvided, expectedOpsGuard);
        if (!updated) return jsonError(c, 409, 'Source changed elsewhere, reload before saving');
        return c.json({ source: await getSource(db, id) });
    });

    app.delete('/admin/api/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        await deleteSourceAndInvalidateOutputs(db, id);
        return c.json({ ok: true });
    });

    app.post('/admin/api/sources/:id/refresh', async (c) => {
        const env = c.env as HangarEnv;
        try {
            const result = await refreshSource(env.DB!, cryptoBox(env), Number(c.req.param('id')), { manual: true, fetchText: deps.fetchText });
            return c.json(result);
        } catch (error) {
            if (error instanceof ConflictError) return jsonError(c, 409, error.message);
            if (error instanceof RefreshError) return jsonError(c, 502, error.message, { kind: error.kind });
            return jsonError(c, 500, error instanceof Error ? error.message : 'refresh failed');
        }
    });

    app.put('/admin/api/sources/:id/operators', async (c) => {
        const env = c.env as HangarEnv;
        const db = env.DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ operators?: HangarSourceOperator[]; expectedOpsVersion?: number }>(c).catch(() => null);
        if (!body || !Array.isArray(body.operators)) return jsonError(c, 400, 'operators array is required');
        const expectedOpsVersion = Number(body.expectedOpsVersion);
        if (body.expectedOpsVersion === undefined || body.expectedOpsVersion === null || !Number.isInteger(expectedOpsVersion) || expectedOpsVersion < 1) {
            return jsonError(c, 400, 'expectedOpsVersion is required');
        }
        let operators: HangarSourceOperator[];
        try { operators = validateOperators(body.operators); } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        const source = await getSource(db, id, true);
        if (!source) return jsonError(c, 404, 'Source not found');
        if (source.status === 'pending_review') return jsonError(c, 409, '该源有待确认快照，请先接受或丢弃再修改处理规则');
        if (expectedOpsVersion !== Number(source.ops_version ?? 0)) {
            return jsonError(c, 409, 'Operators changed elsewhere, reload before saving');
        }
        // Validate the chain against current nodes before persisting it.
        try {
            const rawJson = source.raw_nodes_json ? String(source.raw_nodes_json) : (source.nodes_json ? String(source.nodes_json) : '');
            const base = rawJson ? JSON.parse(rawJson) as NormalizedNode[] : [];
            if (base.length) applyOperators(base, operators);
        } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        const saved = await saveSourceOperatorsAndClaim(db, id, JSON.stringify(operators), expectedOpsVersion);
        if ('reason' in saved) {
            if (saved.reason === 'not_found') return jsonError(c, 404, 'Source not found');
            if (saved.reason === 'pending_review') return jsonError(c, 409, '该源有待确认快照，请先接受或丢弃再修改处理规则');
            if (saved.reason === 'version_conflict') return jsonError(c, 409, 'Operators changed elsewhere, reload before saving');
            return jsonError(c, 409, 'Source is being refreshed, retry after it finishes');
        }
        const opsVersion = saved.opsVersion;
        let refreshStatus = 'saved';
        if (saved.enabled) {
            try {
                const result = await refreshSource(db, cryptoBox(env), id, { manual: true, fetchText: deps.fetchText, claimedId: saved.claimId });
                refreshStatus = result.status === 'pending_review' ? 'pending_review' : 'refreshed';
            } catch { refreshStatus = 'saved_refresh_failed'; }
        } else {
            refreshStatus = 'skipped_disabled';
        }
        return c.json({ source: await getSource(db, id), opsVersion, refreshStatus });
    });

    app.post('/admin/api/sources/:id/accept-pending', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const source = await getSource(db, id, true);
        if (!source || source.status !== 'pending_review') return jsonError(c, 409, 'No pending snapshot to accept');
        const body = await readJson<{ expectedOpsVersion?: number; expectedSnapshotHash?: string }>(c).catch(() => ({} as { expectedOpsVersion?: number; expectedSnapshotHash?: string }));
        const expected = Number(body.expectedOpsVersion);
        const expectedHash = typeof body.expectedSnapshotHash === 'string' ? body.expectedSnapshotHash : '';
        if (!Number.isInteger(expected) || expected < 1 || !expectedHash) {
            return jsonError(c, 400, 'expectedOpsVersion and expectedSnapshotHash are required');
        }
        const accepted = await acceptPendingSource(db, id, expected, expectedHash);
        if (!accepted) return jsonError(c, 409, 'Pending snapshot changed, refresh the page');
        return c.json({ source: await getSource(db, id) });
    });

    app.post('/admin/api/sources/:id/discard-pending', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ expectedOpsVersion?: number; expectedSnapshotHash?: string }>(c).catch(() => ({} as { expectedOpsVersion?: number; expectedSnapshotHash?: string }));
        const expected = Number(body.expectedOpsVersion);
        const expectedHash = typeof body.expectedSnapshotHash === 'string' ? body.expectedSnapshotHash : '';
        if (!Number.isInteger(expected) || expected < 1 || !expectedHash) {
            return jsonError(c, 400, 'expectedOpsVersion and expectedSnapshotHash are required');
        }
        const discarded = await discardPendingSource(db, id, expected, expectedHash);
        if (!discarded) return jsonError(c, 409, 'Pending snapshot changed, refresh the page');
        return c.json({ ok: true });
    });

    app.post('/admin/api/refresh-due', async (c) => {
        const env = c.env as HangarEnv;
        const result = await runScheduledRefresh(env.DB!, cryptoBox(env));
        return c.json(result);
    });

    // ---------- templates API ----------
    app.get('/admin/api/templates', async (c) => c.json({ templates: await listTemplates((c.env as HangarEnv).DB!), catalog: getRuleCatalog() }));

    app.post('/admin/api/templates', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<{ name?: string; desc?: string; is_default?: boolean; base_preset?: string; selected_rules_json?: unknown; selectedRules?: unknown; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown }>(c).catch(() => null);
        if (!body?.name) return jsonError(c, 400, 'name is required');
        if (body.base_preset !== undefined && !isKnownPreset(body.base_preset)) return jsonError(c, 400, 'Unknown base_preset');
        const customRulesJson = body.custom_rules_json ?? JSON.stringify(body.customRules ?? []);
        let selectedRulesJson: string | null = null;
        try {
            parseCustomRules(customRulesJson);
            selectedRulesJson = parseSelectedRules(body.selected_rules_json ?? body.selectedRules);
        } catch (error) { return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid customRules'); }
        const template = await createTemplate(db, {
            name: String(body.name), desc: body.desc ?? null, is_default: Boolean(body.is_default),
            base_preset: body.base_preset ?? 'balanced', selected_rules_json: selectedRulesJson, group_by_country: body.group_by_country !== false,
            auto_select: body.auto_select !== false, custom_rules_json: customRulesJson,
        });
        return c.json({ template }, 201 as never);
    });

    app.put('/admin/api/templates/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ name?: string; desc?: string; is_default?: boolean; base_preset?: string; selected_rules_json?: unknown; selectedRules?: unknown; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown; version?: number }>(c).catch(() => null);
        if (!body?.name || typeof body.version !== 'number') return jsonError(c, 400, 'name and version are required');
        if (body.base_preset !== undefined && !isKnownPreset(body.base_preset)) return jsonError(c, 400, 'Unknown base_preset');
        const customRulesJson = body.custom_rules_json ?? JSON.stringify(body.customRules ?? []);
        let selectedRulesJson: string | null = null;
        try {
            parseCustomRules(customRulesJson);
            selectedRulesJson = parseSelectedRules(body.selected_rules_json ?? body.selectedRules);
        } catch (error) { return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid customRules'); }
        const existingTemplate = await getTemplate(db, id);
        const contentChanged = !existingTemplate
            || String(existingTemplate.base_preset ?? '') !== String(body.base_preset ?? 'balanced')
            || (existingTemplate.selected_rules_json == null ? null : String(existingTemplate.selected_rules_json)) !== selectedRulesJson
            || Number(existingTemplate.group_by_country ?? 1) !== (body.group_by_country === false ? 0 : 1)
            || Number(existingTemplate.auto_select ?? 1) !== (body.auto_select === false ? 0 : 1)
            || String(existingTemplate.custom_rules_json ?? '[]') !== String(customRulesJson);
        const updated = await updateTemplate(db, id, {
            name: String(body.name), desc: body.desc ?? null, is_default: Boolean(body.is_default),
            base_preset: body.base_preset ?? 'balanced', selected_rules_json: selectedRulesJson, group_by_country: body.group_by_country !== false,
            auto_select: body.auto_select !== false, custom_rules_json: customRulesJson,
        }, body.version, { invalidateOutputs: contentChanged, clearCaches: true });
        if (!updated) return jsonError(c, 409, 'Template changed elsewhere, reload before saving');
        return c.json({ template: updated });
    });

    app.delete('/admin/api/templates/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const refs = await templateReferenceCount(db, id);
        if (refs > 0) return jsonError(c, 409, `Template is used by ${refs} output(s)`, { references: refs });
        await deleteTemplate(db, id);
        return c.json({ ok: true });
    });

    app.post('/admin/api/templates/preview', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<{ templateId?: number; base_preset?: string; selected_rules_json?: unknown; selectedRules?: unknown; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown; sourceIds?: number[]; format?: string }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const format = (['clash', 'singbox', 'surge', 'v2ray'].includes(String(body.format ?? '')) ? String(body.format) : 'clash') as OutputFormat;
        const hasDraft = body.base_preset !== undefined || body.group_by_country !== undefined || body.auto_select !== undefined
            || body.custom_rules_json !== undefined || body.customRules !== undefined
            || body.selected_rules_json !== undefined || body.selectedRules !== undefined;
        let draftSelected: string | null | undefined;
        if (body.selected_rules_json !== undefined || body.selectedRules !== undefined) {
            try { draftSelected = parseSelectedRules(body.selected_rules_json ?? body.selectedRules); }
            catch (error) { return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid selected rules'); }
        }
        const templateRow: Row | null = body.templateId ? await getTemplate(db, Number(body.templateId)) : null;
        const rowSelected = templateRow?.selected_rules_json === null || templateRow?.selected_rules_json === undefined ? null : String(templateRow.selected_rules_json);
        const template = !hasDraft && templateRow ? {
            base_preset: String(templateRow.base_preset ?? 'balanced'),
            selected_rules_json: rowSelected,
            group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
            auto_select: Number(templateRow.auto_select ?? 1) === 1,
            custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
        } : {
            base_preset: body.base_preset ?? (templateRow ? String(templateRow.base_preset ?? 'balanced') : 'balanced'),
            selected_rules_json: draftSelected !== undefined ? draftSelected : rowSelected,
            group_by_country: body.group_by_country !== undefined ? body.group_by_country : (templateRow ? Number(templateRow.group_by_country ?? 1) === 1 : true),
            auto_select: body.auto_select !== undefined ? body.auto_select : (templateRow ? Number(templateRow.auto_select ?? 1) === 1 : true),
            custom_rules_json: body.custom_rules_json ?? (body.customRules !== undefined ? JSON.stringify(body.customRules) : (templateRow ? String(templateRow.custom_rules_json ?? '[]') : '[]')),
        };
        const sourceIds = body.sourceIds ?? (await listSources(db)).filter(s => Number(s.enabled) === 1).map(s => Number(s.id));
        const nodes = await loadNodesForSelection(db, { sources: sourceIds, mode: 'all' });
        try {
            const stats = await renderWithStats(nodes, template, format);
            const groups = format === 'v2ray' ? [] : format === 'singbox' ? parseSingboxGroups(stats.text) : format === 'surge' ? parseSurgeGroups(stats.text) : parseClashGroups(stats.text);
            return c.json({ groups, nodeCount: nodes.length, exported: stats.exported, dropped: stats.dropped, format });
        } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid template preview');
        }
    });

    // ---------- outputs API ----------
    app.get('/admin/api/outputs', async (c) => c.json({ outputs: await listOutputs((c.env as HangarEnv).DB!) }));

    app.get('/admin/api/nodes', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const out: Array<Record<string, unknown>> = [];
        for (const source of sources) {
            if (Number(source.enabled) !== 1 || !isSourceContentCurrent(source)) continue;
            const full = await getSource(db, Number(source.id), true);
            const nodes = full?.nodes_json ? JSON.parse(String(full.nodes_json)) as NormalizedNode[] : [];
            for (const node of nodes) out.push({ sourceId: Number(source.id), sourceName: String(source.name), name: node.name, country: node.country, nodeKey: node.nodeKey, proto: String(node.proxy.type ?? '') });
        }
        return c.json({ nodes: out });
    });

    app.post('/admin/api/outputs', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<Record<string, unknown>>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const name = String(body.name ?? '').trim();
        const format = String(body.format ?? '');
        if (!name) return jsonError(c, 400, 'name is required');
        if (!['clash', 'singbox', 'surge', 'v2ray'].includes(format)) return jsonError(c, 400, 'format must be clash, singbox, surge or v2ray');
        const selection = (body.selection ?? {}) as OutputSelection;
        const selectedSourceIds = selectionSourceIds(selection);
        if (selectedSourceIds.length === 0 || !selectedSourceIds.every(id => Number.isInteger(id) && id > 0)) {
            return jsonError(c, 400, 'selection.sources is required');
        }
        const policyTemplateId = body.policyTemplateId === undefined || body.policyTemplateId === null ? null : Number(body.policyTemplateId);
        if (format !== 'v2ray') {
            if (!policyTemplateId) return jsonError(c, 400, 'policyTemplateId is required for this format');
            if (!(await getTemplate(db, policyTemplateId))) return jsonError(c, 400, 'Policy template not found');
        }
        const quotaMode = String(body.quotaMode ?? 'none');
        if (!['none', 'pulls', 'upstream'].includes(quotaMode)) return jsonError(c, 400, 'Invalid quotaMode');
        let quotaLimit: number | null = null;
        let quotaLimitBytes: number | null = null;
        if (quotaMode === 'pulls') {
            quotaLimit = positiveSafeInteger(body.quotaLimit);
            if (quotaLimit === null) return jsonError(c, 400, 'quotaLimit must be a positive integer');
        } else if (quotaMode === 'upstream') {
            quotaLimitBytes = positiveSafeInteger(body.quotaLimitBytes);
            if (quotaLimitBytes === null) return jsonError(c, 400, 'quotaLimitBytes must be a positive integer');
        }
        const userinfoMode = String(body.userinfoMode ?? 'none');
        const userinfoSourceId = body.userinfoSourceId ? Number(body.userinfoSourceId) : null;
        if (quotaMode === 'upstream' && (userinfoMode !== 'pinned' || !userinfoSourceId)) {
            return jsonError(c, 400, 'Upstream quota requires pinned userinfo source');
        }
        const pinnedError = await validatePinnedUserinfoSource(db, userinfoMode, userinfoSourceId, selectedSourceIds);
        if (pinnedError) return jsonError(c, 400, pinnedError);
        const selectedNodes = await loadNodesForSelection(db, selection);
        if (selectedNodes.length === 0) return jsonError(c, 400, 'Selection matches zero nodes');
        if (selectedNodes.length > HANGAR_LIMITS.maxOutputNodes) {
            return jsonError(c, 400, `Output selection exceeds the ${HANGAR_LIMITS.maxOutputNodes}-node limit`, { count: selectedNodes.length });
        }
        const token = randomToken('hgr_');
        const tokenHash = await sha256Hex(token);
        let storedSelection: OutputSelection = { ...selection };
        if (storedSelection.mode === 'pins') {
            const rawNodes = await loadRawNodesForSources(db, selectedSourceIds);
            storedSelection.pinMeta = buildPinMeta(Array.isArray(storedSelection.pins) ? storedSelection.pins : [], selectedNodes, undefined, rawNodes);
        } else {
            delete storedSelection.pinMeta;
        }
        const output = await createOutput(db, tokenHash, token.slice(-4), {
            name, format, selection: storedSelection as Record<string, unknown>, policyTemplateId: format === 'v2ray' ? null : policyTemplateId,
            quotaMode, quotaPeriod: String(body.quotaPeriod ?? 'monthly') === 'total' ? 'total' : 'monthly',
            quotaLimit, quotaLimitBytes, userinfoMode, userinfoSourceId,
        });
        c.header('Cache-Control', 'no-store');
        const { token_hash, prev_token_hash, rendered_cache, ...safeOutput } = output as Row & { token_hash?: string; prev_token_hash?: string; rendered_cache?: string };
        void token_hash; void prev_token_hash; void rendered_cache;
        return c.json({ output: safeOutput, token, url: `/sub/${token}` }, 201 as never);
    });

    app.get('/admin/api/outputs/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return jsonError(c, 404, 'Output not found');
        const recoveredSelection = await recoverOutputPinMeta(db, output);
        output.selection_json = JSON.stringify(recoveredSelection);
        const { token_hash, prev_token_hash, rendered_cache, ...safe } = output as Row & { token_hash?: string; prev_token_hash?: string; rendered_cache?: string };
        void token_hash; void prev_token_hash; void rendered_cache;
        let stalePins: Array<Record<string, unknown>> = [];
        try {
            const selection = parseOutputSelection(output.selection_json);
            if (selection.mode === 'pins' && Array.isArray(selection.pins)) {
                const nodes = await loadNodesForSelection(db, { sources: selection.sources ?? [], mode: 'all' });
                const rawNames = await loadRawNameMapForSources(db, selectionSourceIds(selection));
                const candidates = nodes.map(node => {
                    const rawName = rawNames.get(node.nodeKey)
                        ?? (typeof node.proxy?.tag === 'string' && node.proxy.tag ? node.proxy.tag : node.name);
                    return { ...node, rawName };
                });
                stalePins = stalePinDetails(selection, candidates) as unknown as Array<Record<string, unknown>>;
            }
        } catch { stalePins = []; }
        return c.json({ output: safe, stalePins });
    });

    app.put('/admin/api/outputs/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const existing = await getOutputById(db, id);
        if (!existing) return jsonError(c, 404, 'Output not found');
        const body = await readJson<Record<string, unknown>>(c).catch(() => null);
        if (!body || typeof body.version !== 'number' || Number(body.version) !== Number(existing.version)) {
            return jsonError(c, 409, 'Output changed elsewhere, reload before saving');
        }
        const nextQuotaMode = body.quotaMode !== undefined ? String(body.quotaMode) : String(existing.quota_mode);
        if (!['none', 'pulls', 'upstream'].includes(nextQuotaMode)) return jsonError(c, 400, 'Invalid quotaMode');
        const nextUserinfoMode = body.userinfoMode !== undefined ? String(body.userinfoMode) : String(existing.userinfo_mode);
        const nextSource = body.userinfoSourceId !== undefined ? (body.userinfoSourceId ? Number(body.userinfoSourceId) : null) : (existing.userinfo_source_id ? Number(existing.userinfo_source_id) : null);
        if (!['pinned', 'auto', 'none'].includes(nextUserinfoMode)) return jsonError(c, 400, 'Invalid userinfoMode');
        const existingSelection = parseOutputSelection(existing.selection_json);
        const selectionChanged = body.selection !== undefined;
        const nextSelection = selectionChanged ? (body.selection as OutputSelection) : existingSelection;
        if (!nextSelection || typeof nextSelection !== 'object') return jsonError(c, 400, 'Invalid selection');
        const nextSourceIds = selectionSourceIds(nextSelection);
        const userinfoChanged = body.userinfoMode !== undefined || body.userinfoSourceId !== undefined;
        if (nextSourceIds.length === 0 || !nextSourceIds.every(id => Number.isInteger(id) && id > 0)) {
            return jsonError(c, 400, 'Selection must include at least one source');
        }
        let nextLimit: number | null = null;
        let nextLimitBytes: number | null = null;
        if (nextQuotaMode === 'pulls') {
            nextLimit = positiveSafeInteger(body.quotaLimit !== undefined ? body.quotaLimit : existing.quota_limit);
            if (nextLimit === null) return jsonError(c, 400, 'quotaLimit must be a positive integer');
        }
        if (nextQuotaMode === 'upstream') {
            nextLimitBytes = positiveSafeInteger(body.quotaLimitBytes !== undefined ? body.quotaLimitBytes : existing.quota_limit_bytes);
            if (nextLimitBytes === null) return jsonError(c, 400, 'quotaLimitBytes must be a positive integer');
            if (nextUserinfoMode !== 'pinned' || !nextSource) return jsonError(c, 400, 'Upstream quota requires a pinned userinfo source');
            if (String(existing.quota_mode) === 'upstream' && (nextUserinfoMode !== String(existing.userinfo_mode) || String(nextSource ?? '') !== String(existing.userinfo_source_id ?? ''))) {
                return jsonError(c, 409, 'Upstream quota is enabled: turn off the soft limit before changing its traffic source');
            }
        }
        if (selectionChanged || userinfoChanged || body.quotaMode !== undefined) {
            const pinnedError = await validatePinnedUserinfoSource(db, nextUserinfoMode, nextSource, nextSourceIds);
            if (pinnedError) return jsonError(c, 400, pinnedError);
        }
        const existingTemplateId = existing.policy_template_id ? Number(existing.policy_template_id) : null;
        let nextTemplateId = body.policyTemplateId !== undefined
            ? (body.policyTemplateId ? Number(body.policyTemplateId) : null)
            : existingTemplateId;
        if (String(existing.format) !== 'v2ray') {
            if (!nextTemplateId || !(await getTemplate(db, nextTemplateId))) {
                return jsonError(c, 400, 'policyTemplateId is required for this format');
            }
        }
        let nextSelectedNodes: NormalizedNode[] = [];
        if (selectionChanged || (body.selection !== undefined && nextSelection.mode === 'pins')) {
            nextSelectedNodes = await loadNodesForSelection(db, nextSelection);
        }
        if (selectionChanged) {
            const selectedNodes = nextSelectedNodes;
            if (selectedNodes.length > HANGAR_LIMITS.maxOutputNodes) {
                return jsonError(c, 400, `Output selection exceeds the ${HANGAR_LIMITS.maxOutputNodes}-node limit`, { count: selectedNodes.length });
            }
            if (selectedNodes.length === 0) {
                const existingPins = existingSelection.mode === 'pins' && Array.isArray(existingSelection.pins) ? existingSelection.pins : [];
                const nextPins = Array.isArray(nextSelection.pins) ? nextSelection.pins : [];
                const normalizeIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b).join(',');
                const normalizePins = (pins: string[]) => [...new Set(pins)].sort().join('\u0000');
                const sameSources = normalizeIds(selectionSourceIds(existingSelection)) === normalizeIds(nextSourceIds);
                const retainedStalePins = existingSelection.mode === 'pins' && nextSelection.mode === 'pins'
                    && sameSources && nextPins.length > 0
                    && normalizePins(existingPins) === normalizePins(nextPins);
                if (!retainedStalePins) return jsonError(c, 400, 'Selection matches zero nodes');
            }
        }
        const contentChanged = canonicalSelectionKey(existingSelection) !== canonicalSelectionKey(nextSelection)
            || nextTemplateId !== existingTemplateId;
        const fields: Record<string, unknown> = { version: Number(existing.version) + 1 };
        if (contentChanged) {
            fields.cache_state = 'dirty';
            fields.cache_key = null;
            fields.rendered_cache = null;
            fields.cache_bytes = 0;
            fields.cache_rendered_at = null;
            fields.render_started_at = null;
            fields.render_backoff_until = null;
            fields.render_failures = 0;
        }
        if (body.name !== undefined) fields.name = String(body.name).trim();
        if (body.enabled !== undefined) fields.enabled = body.enabled ? 1 : 0;
        let persistedSelection: OutputSelection = nextSelection;
        let pinMetaChanged = false;
        if (body.selection !== undefined) {
            persistedSelection = { ...nextSelection };
            if (persistedSelection.mode === 'pins') {
                const rawNodes = await loadRawNodesForSources(db, nextSourceIds);
                persistedSelection.pinMeta = buildPinMeta(
                    Array.isArray(persistedSelection.pins) ? persistedSelection.pins : [],
                    nextSelectedNodes,
                    existingSelection.pinMeta,
                    rawNodes
                );
            } else {
                delete persistedSelection.pinMeta;
            }
            pinMetaChanged = JSON.stringify(persistedSelection.pinMeta ?? {}) !== JSON.stringify(existingSelection.pinMeta ?? {});
        }
        if (body.selection !== undefined && (canonicalSelectionKey(existingSelection) !== canonicalSelectionKey(nextSelection) || pinMetaChanged)) {
            fields.selection_json = JSON.stringify(persistedSelection);
        }
        if (body.policyTemplateId !== undefined) fields.policy_template_id = body.policyTemplateId ? Number(body.policyTemplateId) : null;
        fields.quota_mode = nextQuotaMode;
        if (body.quotaPeriod !== undefined) fields.quota_period = String(body.quotaPeriod) === 'total' ? 'total' : 'monthly';
        if (nextQuotaMode === 'pulls') {
            fields.quota_limit = nextLimit;
            fields.quota_limit_bytes = null;
        } else if (nextQuotaMode === 'upstream') {
            fields.quota_limit = null;
            fields.quota_limit_bytes = nextLimitBytes;
        } else {
            fields.quota_limit = null;
            fields.quota_limit_bytes = null;
        }
        if (body.userinfoMode !== undefined) fields.userinfo_mode = String(body.userinfoMode);
        if (body.userinfoSourceId !== undefined) fields.userinfo_source_id = body.userinfoSourceId ? Number(body.userinfoSourceId) : null;
        const updated = await updateOutputCas(db, id, fields, Number(existing.version), contentChanged);
        if (!updated) return jsonError(c, 409, 'Output changed elsewhere, reload before saving');
        if (updated) {
            const { token_hash, prev_token_hash, rendered_cache, ...safeOutput } = updated as Row & { token_hash?: string; prev_token_hash?: string; rendered_cache?: string };
            void token_hash; void prev_token_hash; void rendered_cache;
            return c.json({ output: safeOutput });
        }
        return c.json({ output: null });
    });

    app.post('/admin/api/outputs/:id/regenerate-token', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const existing = await getOutputById(db, id);
        if (!existing) return jsonError(c, 404, 'Output not found');
        const body = await readJson<{ version?: number }>(c).catch(() => null);
        if (!body || typeof body.version !== 'number') return jsonError(c, 400, 'version is required');
        if (Number(body.version) !== Number(existing.version)) {
            return jsonError(c, 409, 'Output changed elsewhere, reload before rotating');
        }
        const token = randomToken('hgr_');
        const tokenHash = await sha256Hex(token);
        const updated = await updateOutputCas(db, id, {
            prev_token_hash: String(existing.token_hash),
            prev_token_expires_at: nowSeconds() + 7 * 24 * 3600,
            token_hash: tokenHash,
            token_hint: token.slice(-4),
            version: Number(existing.version) + 1,
        }, Number(body.version));
        if (!updated) return jsonError(c, 409, 'Output changed elsewhere, reload before rotating');
        await recordRotatedTokenHistory(db, id, String(existing.token_hash), nowSeconds() + 7 * 24 * 3600).catch(() => {});
        c.header('Cache-Control', 'no-store');
        return c.json({ token, url: `/sub/${token}`, version: Number(updated.version ?? Number(body.version) + 1) });
    });

    app.delete('/admin/api/outputs/:id', async (c) => {
        await deleteOutput((c.env as HangarEnv).DB!, Number(c.req.param('id')));
        return c.json({ ok: true });
    });

    app.post('/admin/api/outputs/:id/preview', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return jsonError(c, 404, 'Output not found');
        const format = String(output.format) as OutputFormat;
        const selection = parseOutputSelection(output.selection_json);
        const nodes = await loadNodesForSelection(db, selection);
        if (nodes.length === 0) return jsonError(c, 503, 'No nodes available for this output');
        if (nodes.length > HANGAR_LIMITS.maxOutputNodes) return jsonError(c, 413, 'Output exceeds node limit', { count: nodes.length });
        let template: TemplateSpec;
        if (format === 'v2ray') {
            template = { base_preset: 'minimal', selected_rules_json: null, group_by_country: false, auto_select: false, custom_rules_json: '[]' };
        } else {
            const templateRow = output.policy_template_id ? await getTemplate(db, Number(output.policy_template_id)) : null;
            if (!templateRow) {
                return jsonError(c, 503, '策略模板缺失', {
                    status: 503, reason: 'missing_policy_template', detail: '策略模板缺失',
                    publicMsg: 'Subscription is misconfigured', internalReason: 'missing_policy_template',
                });
            }
            template = {
                base_preset: String(templateRow.base_preset ?? 'balanced'),
                selected_rules_json: templateRow.selected_rules_json === null || templateRow.selected_rules_json === undefined ? null : String(templateRow.selected_rules_json),
                group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
                auto_select: Number(templateRow.auto_select ?? 1) === 1,
                custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
            };
        }
        const diagnosis = await deriveOutputStatus(db, output);
        let cachePath = 'none';
        let deliveredText: string | null = null;
        try {
            const preflight = await preflightOutput(db, output);
            if (preflight.kind === 'ready') {
                const prevRow = await getPrevCache(db, Number(output.id));
                const cache = assessOutputCache(output, preflight.cacheKey!, nowSeconds(), prevRow);
                if (cache.cacheHit && cache.currentBody !== null) {
                    cachePath = 'hit';
                    deliveredText = cache.currentBody;
                } else if (cache.delivery === 'render') {
                    cachePath = 'lazy';
                } else if (cache.delivery === 'prev' && cache.lastGoodBody !== null) {
                    cachePath = 'prev';
                    deliveredText = cache.lastGoodBody;
                }
            }
        } catch { cachePath = 'none'; }
        const stats = await renderWithStats(nodes, template, format).catch(() => null);
        if (!stats && deliveredText === null) return jsonError(c, 503, 'Render failed', { status: 503, reason: 'render_failed' });
        const text = deliveredText ?? stats!.text;
        const bytes = new TextEncoder().encode(text).byteLength;
        if (bytes > HANGAR_LIMITS.maxRenderedCacheBytes) return jsonError(c, 413, 'Rendered output exceeds the size limit', { bytes });
        const contentType = format === 'clash' ? 'text/yaml; charset=utf-8'
            : format === 'singbox' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
        const userinfo = await userinfoHeader(db, output).catch(() => undefined);
        const headers: Record<string, string> = {
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
            'X-Hangar-Cache': cachePath,
        };
        if (userinfo) headers['subscription-userinfo'] = userinfo;
        return c.json({
            format, bytes, nodeCount: nodes.length, sourceCount: selectionSourceIds(selection).length,
            text, groups: format === 'v2ray' ? [] : format === 'clash' ? parseClashGroups(text) : format === 'singbox' ? parseSingboxGroups(text) : parseSurgeGroups(text),
            exportedNodeCount: stats ? stats.exported : null, dropped: stats ? stats.dropped : [],
            headers, cachePath, diagnosis, textOrigin: deliveredText !== null ? 'cache' : 'rendered',
        });
    });

    app.post('/admin/api/outputs/:id/test-pull', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return jsonError(c, 404, 'Output not found');
        const derived = await deriveOutputStatus(db, output);
        const recentPulls = await listPulls(db, Number(output.id), 1).catch(() => []);
        const lastRealPull = recentPulls[0] ? {
            ts: Number(recentPulls[0].ts), status: String(recentPulls[0].status),
            cachePath: String(recentPulls[0].cache_path ?? 'none'), bytes: Number(recentPulls[0].bytes ?? 0),
            internalReason: recentPulls[0].internal_reason ? String(recentPulls[0].internal_reason) : null,
        } : null;
        if (derived.status === 'disabled') return c.json({ status: 403, reason: 'disabled', publicMsg: 'Subscription disabled', internalReason: 'disabled', lastRealPull });
        if (derived.httpStatus !== 200) {
            return c.json({
                status: derived.httpStatus,
                reason: derived.reason,
                publicMsg: derived.publicMsg,
                internalReason: derived.internalReason,
                detail: derived.detail,
                alerts: derived.alerts,
                lastRealPull,
            });
        }
        // Dry run: actually render in the output's format (no quota, no pull
        // record, no cache write) so format incompatibility and render
        // failures surface here instead of on the client's first pull.
        const format = String(output.format) as OutputFormat;
        let render: Record<string, unknown> = { ok: false, error: 'render_unavailable' };
        try {
            const preflight = await preflightOutput(db, output);
            if (preflight.kind === 'ready' && preflight.template) {
                const stats = await renderWithStats(preflight.nodes, preflight.template, format);
                render = {
                    ok: true,
                    bytes: new TextEncoder().encode(stats.text).byteLength,
                    exported: stats.exported,
                    dropped: stats.dropped.slice(0, 20),
                    droppedCount: stats.dropped.length,
                };
            }
        } catch (error) {
            render = { ok: false, error: error instanceof Error ? error.message : 'render_failed' };
        }
        return c.json({
            status: render.ok ? 200 : 503, reason: render.ok ? 'ok' : 'render_failed', nodeCount: derived.nodeCount,
            cacheState: String(output.cache_state ?? ''), detail: derived.detail, alerts: derived.alerts,
            render, lastRealPull,
        });
    });

    app.post('/admin/api/outputs/dry-run', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<{ format?: string; selection?: OutputSelection; policyTemplateId?: number | null }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const format = String(body.format ?? '') as OutputFormat;
        if (!['clash', 'singbox', 'surge', 'v2ray'].includes(format)) return jsonError(c, 400, 'Invalid format');
        const selection = (body.selection ?? {}) as OutputSelection;
        if (selectionSourceIds(selection).length === 0) return jsonError(c, 400, 'selection.sources is required');
        let template: TemplateSpec = { base_preset: 'minimal', selected_rules_json: null, group_by_country: false, auto_select: false, custom_rules_json: '[]' };
        if (format !== 'v2ray') {
            const templateRow = body.policyTemplateId ? await getTemplate(db, Number(body.policyTemplateId)) : null;
            if (!templateRow) return jsonError(c, 400, 'Policy template not found');
            template = {
                base_preset: String(templateRow.base_preset ?? 'balanced'),
                selected_rules_json: templateRow.selected_rules_json === null || templateRow.selected_rules_json === undefined ? null : String(templateRow.selected_rules_json),
                group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
                auto_select: Number(templateRow.auto_select ?? 1) === 1,
                custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
            };
        }
        const nodes = await loadNodesForSelection(db, selection);
        if (nodes.length > HANGAR_LIMITS.maxOutputNodes) return jsonError(c, 400, `Selection exceeds the ${HANGAR_LIMITS.maxOutputNodes}-node limit`, { count: nodes.length });
        try {
            const stats = await renderWithStats(nodes, template, format);
            return c.json({ format, nodeCount: nodes.length, exported: stats.exported, dropped: stats.dropped.slice(0, 50), droppedCount: stats.dropped.length, bytes: new TextEncoder().encode(stats.text).byteLength });
        } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Render failed');
        }
    });

    app.get('/admin/api/settings', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const stored = await getAppSettings(db).catch(() => ({} as Record<string, string>));
        return c.json({
            settings: {
                default_format: ['clash', 'singbox', 'surge', 'v2ray'].includes(stored.default_format ?? '') ? stored.default_format : 'clash',
                default_refresh_minutes: [0, 60, 120, 240, 360, 720, 1440].includes(Number(stored.default_refresh_minutes)) ? Number(stored.default_refresh_minutes) : 360,
                default_template_id: stored.default_template_id ? Number(stored.default_template_id) : null,
            },
        });
    });

    app.put('/admin/api/settings', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<{ default_format?: string; default_refresh_minutes?: number; default_template_id?: number | null }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const values: Record<string, string> = {};
        if (body.default_format !== undefined) {
            if (!['clash', 'singbox', 'surge', 'v2ray'].includes(String(body.default_format))) return jsonError(c, 400, 'Invalid default_format');
            values.default_format = String(body.default_format);
        }
        if (body.default_refresh_minutes !== undefined) {
            if (![0, 60, 120, 240, 360, 720, 1440].includes(Number(body.default_refresh_minutes))) return jsonError(c, 400, 'Invalid default_refresh_minutes');
            values.default_refresh_minutes = String(Number(body.default_refresh_minutes));
        }
        if (body.default_template_id !== undefined) {
            if (body.default_template_id === null) values.default_template_id = '';
            else {
                if (!(await getTemplate(db, Number(body.default_template_id)))) return jsonError(c, 400, 'Default template not found');
                values.default_template_id = String(Number(body.default_template_id));
            }
        }
        await setAppSettings(db, values);
        return c.json({ ok: true });
    });

    app.get('/admin/api/pulls', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const status = c.req.query('status');
        const pulls = await listPulls(db, undefined, 200, status && status !== 'all' ? status : undefined);
        return c.json({ pulls });
    });

    app.get('/sub/:token', async (c) => {
        const env = c.env as HangarEnv;
        if (!env.DB) return c.text('503 subscription unavailable', 503);
        const result = await handleSubPull(env.DB, c.req.param('token') ?? '', {
            ua: c.req.header('User-Agent') ?? undefined,
            ip: c.req.header('CF-Connecting-IP') ?? undefined,
        });
        c.header('Content-Type', result.contentType);
        c.header('Cache-Control', 'no-store');
        c.header('X-Hangar-Cache', result.cachePath);
        if (result.subscriptionUserinfo) c.header('subscription-userinfo', result.subscriptionUserinfo);
        return c.text(result.body, result.status as never);
    });

    return app;
}

// ---------- pages (server-rendered) ----------

function fmtTime(ts: unknown): string {
    const n = Number(ts ?? 0);
    if (!n) return '—';
    return new Date(n * 1000).toLocaleString('zh-CN', { hour12: false });
}

function trafficText(source: Row): string {
    try {
        const t = source.traffic_json ? JSON.parse(String(source.traffic_json)) as { upload?: number; download?: number; total?: number; expire?: number } : null;
        if (!t) return '无用量信息';
        const gb = (v?: number) => v === undefined ? '—' : `${(v / 1073741824).toFixed(1)}GiB`;
        const used = gb((t.upload ?? 0) + (t.download ?? 0));
        return `${used} / ${gb(t.total)}${t.expire ? `，${new Date(t.expire * 1000).toLocaleDateString('zh-CN')}到期` : ''}`;
    } catch { return '无用量信息'; }
}

const SHANGHAI_CALENDAR = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

function shanghaiCalendarParts(ts: number): { date: string; hour: number } {
    const values: Record<string, string> = {};
    for (const part of SHANGHAI_CALENDAR.formatToParts(new Date(ts * 1000))) {
        if (part.type !== 'literal') values[part.type] = part.value;
    }
    return {
        date: `${values.year ?? ''}-${values.month ?? ''}-${values.day ?? ''}`,
        hour: Number(values.hour ?? 0) % 24,
    };
}

async function renderOverview(c: Context<AppEnv>, data: {
    sources: Row[]; outputs: Row[]; pulls: Row[]; pending: Row[]; stopped: Row[]; stale: Row[]; totalNodes: number; budget: number;
    statuses: Map<number, OutputDiagnosis>;
    contributions: Map<number, Array<{ sourceId: number; count: number }>>;
}) {
    const { sources, outputs, pulls, pending, stopped, stale, totalNodes, budget, statuses, contributions } = data;
    const firstRun = sources.length === 0;
    const alerted = outputs.filter(output => (statuses.get(Number(output.id))?.alerts.length ?? 0) > 0);
    const stoppedIds = new Set(stopped.map(output => Number(output.id)));
    const sourceIndex = new Map(sources.map((source, index) => [Number(source.id), index]));
    const outputSources = contributions;
    const sourceCenter = (index: number) => index * 88 + 36;
    const outputCenter = (index: number) => index * 120 + 48;
    const flowHeight = Math.max(sources.length * 88 - 16, outputs.length * 120 - 24, 220);
    const pathMarkup: string[] = [];
    const stopMarkup: string[] = [];
    outputs.forEach((output, outputIndex) => {
        const outputId = Number(output.id);
        const isStopped = stoppedIds.has(outputId);
        const y2 = outputCenter(outputIndex);
        for (const entry of outputSources.get(outputId) ?? []) {
            const sourceId = entry.sourceId;
            const sourcePos = sourceIndex.get(sourceId) ?? 0;
            const y1 = sourceCenter(sourcePos);
            const width = Math.max(3, Math.min(12, 3 + Math.log2(1 + entry.count)));
            const dash = isStopped ? ' stroke-dasharray="7 7"' : '';
            pathMarkup.push(`<path class="flow-path" data-flow-source="${sourceId}" data-flow-output="${outputId}" d="M0 ${y1} C200 ${y1} 200 ${y2} 400 ${y2}" fill="none" stroke="#F8C800" stroke-width="${width.toFixed(1)}"${dash} vector-effect="non-scaling-stroke"></path>`);
        }
        if (isStopped) {
            const related = (outputSources.get(outputId) ?? []).map(entry => entry.sourceId).join(',');
            stopMarkup.push(`<g class="flow-stop-mark" data-flow-sources="${related}"><line x1="384" y1="${y2 - 24}" x2="384" y2="${y2 + 24}" stroke="#F8C800" stroke-width="6" stroke-dasharray="10 6"></line><line x1="392" y1="${y2 - 24}" x2="392" y2="${y2 + 24}" stroke="#F8C800" stroke-width="2"></line></g>`);
        }
    });
    const svgMarkup = `<svg role="img" aria-label="订阅源到订阅出口的节点流向" viewBox="0 0 400 ${flowHeight}" preserveAspectRatio="none">${pathMarkup.join('')}${stopMarkup.join('')}</svg>`;
    const sourceHint = (source: Row) => {
        const sourceId = Number(source.id);
        const affected = outputs.filter(output => (outputSources.get(Number(output.id)) ?? []).some(entry => entry.sourceId === sourceId));
        return affected.length > 0
            ? `${String(source.name)} 供给 ${affected.length} 个出口：${affected.map(output => String(output.name)).join('、')}。`
            : `${String(source.name)} 还没有进入任何出口。`;
    };
    return (
        <Shell title="总览" active="overview">
            <div class="page-head">
                <div>
                    <h1>{stopped.length > 0 ? `${stopped.length} 个出口已停止下发，其余正常` : '总览'}</h1>
                    <p class="lead">{sources.filter(source => Number(source.enabled) === 1).length} 个订阅源在线，共 {totalNodes} 个可用节点。今日预计自动刷新 {Math.round(budget * 10) / 10} 次（预算 24 次）。</p>
                </div>
                <div class="page-actions">
                    <a class="btn ghost" href="/admin/sources">添加订阅源</a>
                    <a class="btn yellow" href="/admin/outputs/new">新建出口</a>
                </div>
            </div>
            {firstRun && (
                <div class="card">
                    <h2 style="margin-top:0">还没有可以下发的节点</h2>
                    <p class="sub">完成三步，就能得到一条客户端订阅链接。</p>
                    <ol>
                        <li><strong>添加订阅源</strong>：粘贴机场订阅地址或自建节点文本。 <a href="/admin/sources">添加订阅源 →</a></li>
                        <li><strong>确认策略模板</strong>：已准备好“主力均衡”，可直接使用。 <a href="/admin/templates">查看模板 →</a></li>
                        <li><strong>新建出口</strong>：选节点和客户端格式，生成订阅链接。 <a href="/admin/outputs/new">新建出口 →</a></li>
                    </ol>
                </div>
            )}
            {!firstRun && (
                <>
                    <section class="flow-desktop" aria-label="节点流向">
                        <div class="flow-inner">
                            <div class="flow-heads"><span>订阅源</span><span></span><span>订阅出口和节点数</span></div>
                            <div class="flow-grid">
                                <div class="flow-col">
                                    {sources.map(source => (
                                        <button type="button" class="flow-src" data-flow-source={String(source.id)} data-hint={sourceHint(source)} aria-pressed="false">
                                            <strong>{String(source.name)}</strong>
                                            <span>{Number(source.node_count ?? 0)} 个节点{Number(source.enabled) === 1 ? '' : '，已停用'}{Number(source.refresh_minutes ?? 0) === 0 ? '，手动刷新' : ''}</span>
                                        </button>
                                    ))}
                                </div>
                                <div class="flow-center" style={`min-height:${flowHeight}px`} dangerouslySetInnerHTML={{ __html: svgMarkup }} />
                                <div class="flow-col flow-out-col">
                                    {outputs.map(output => {
                                        const outputId = Number(output.id);
                                        const derived = statuses.get(outputId);
                                        const isStopped = stoppedIds.has(outputId);
                                        return (
                                            <a class={`flow-out${isStopped ? ' stopped' : ''}`} href="/admin/outputs" data-flow-output={String(outputId)} data-flow-sources={(outputSources.get(outputId) ?? []).map(entry => entry.sourceId).join(',')}>
                                                <span>
                                                    <strong>{String(output.name)}</strong><br />
                                                    <span class="flow-meta">{String(output.format)} · {String(output.template_name ?? '不使用模板')} · {derived?.detail ?? ''}</span>
                                                </span>
                                                <span class="flow-count">{derived?.nodeCount ?? 0}</span>
                                            </a>
                                        );
                                    })}
                                    {outputs.length === 0 && <p class="sub" style="color:#DDE2E5">还没有出口</p>}
                                </div>
                            </div>
                            <p class="flow-hint" id="flowHint" data-default="线越粗，供给的节点越多。点一个订阅源，看它影响哪些出口。">线越粗，供给的节点越多。点一个订阅源，看它影响哪些出口。</p>
                        </div>
                    </section>
                    <section class="flow-mobile" aria-label="出口和节点来源">
                        <h2>出口和节点来源</h2>
                        {outputs.map(output => {
                            const outputId = Number(output.id);
                            const derived = statuses.get(outputId);
                            const isStopped = stoppedIds.has(outputId);
                            const relatedSources = (outputSources.get(outputId) ?? [])
                                .map(entry => ({ source: sources[sourceIndex.get(entry.sourceId) ?? 0], count: entry.count }))
                                .filter(item => Boolean(item.source));
                            return (
                                <a class={`flow-mobile-out${isStopped ? ' stopped' : ''}`} href="/admin/outputs">
                                    <span class="top">
                                        <span><span class="name">{String(output.name)}</span><br /><span class="meta">{String(output.format)} · {String(output.template_name ?? '不使用模板')} · {derived?.detail ?? ''}</span></span>
                                        <span class="count">{derived?.nodeCount ?? 0}</span>
                                    </span>
                                    {relatedSources.length > 0 && (
                                        <span class="flow-chips">
                                            {relatedSources.map(item => <span class="flow-chip">{String(item.source.name)} {item.count}</span>)}
                                        </span>
                                    )}
                                </a>
                            );
                        })}
                        {outputs.length === 0 && <p class="sub" style="color:#DDE2E5;margin:10px 0">还没有出口</p>}
                    </section>
                </>
            )}
            <div class="grid2">
                <div class="card">
                    <h3 style="margin-top:0">需要处理</h3>
                    {pending.map(source => <p><span class="warn">有毒快照待确认</span>：{String(source.name)} <a href={`/admin/sources/${source.id}`}>去处理 →</a></p>)}
                    {stale.map(source => <p><span class="warn">用量信息已过期</span>：{String(source.name)}</p>)}
                    {alerted.map(output => <p><span class="warn">软限告警</span>：{String(output.name)} <span class="sub">（{statuses.get(Number(output.id))?.alerts.join('；')}）</span> <a href="/admin/outputs">查看 →</a></p>)}
                    {stopped.map(output => <p><span class="err">出口已停发</span>：{String(output.name)} <span class="sub">（{statuses.get(Number(output.id))?.detail ?? ''}）</span> <a href="/admin/outputs">查看 →</a></p>)}
                    {pending.length + stale.length + stopped.length + alerted.length === 0 && <p class="ok">目前没有需要处理的问题。</p>}
                </div>
                <div class="card">
                    <h3 style="margin-top:0">最近拉取 <a class="sub" href="/admin/pulls" style="font-size:13px">全部记录 →</a></h3>
                    {pulls.map(pull => <p>{fmtTime(pull.ts)} <span class={pull.status === 'ok' ? 'ok' : pull.status === 'blocked' ? 'err' : 'warn'}>{pull.status === 'ok' ? '成功' : pull.status === 'blocked' ? '已拦截' : '出错'}</span> <span class="sub">{String(pull.public_msg ?? pull.internal_reason ?? '')}</span></p>)}
                    {pulls.length === 0 && <p class="sub">暂无拉取记录</p>}
                </div>
            </div>
            <script dangerouslySetInnerHTML={{ __html: `(()=>{
const sources=[...document.querySelectorAll('.flow-src')];
const paths=[...document.querySelectorAll('.flow-path')];
const outs=[...document.querySelectorAll('.flow-out')];
const marks=[...document.querySelectorAll('.flow-stop-mark')];
const hint=document.getElementById('flowHint');
const fallback=hint?.dataset.default||'';
let picked=null;
sources.forEach(btn=>{btn.onclick=()=>{
 const id=btn.dataset.flowSource||'';
 picked=picked===id?null:id;
 sources.forEach(other=>{const on=other.dataset.flowSource===picked;other.classList.toggle('active',on);other.setAttribute('aria-pressed',String(on));other.classList.toggle('dim',!!picked&&!on)});
 paths.forEach(p=>p.classList.toggle('dim',!!picked&&p.dataset.flowSource!==picked));
 outs.forEach(o=>{const rel=!picked||String(o.dataset.flowSources||'').split(',').includes(picked);o.classList.toggle('dim',!rel);o.classList.toggle('highlight',!!picked&&rel)});
 marks.forEach(m=>{const rel=!picked||String(m.dataset.flowSources||'').split(',').includes(picked);m.classList.toggle('dim',!rel)});
 if(hint)hint.textContent=picked?(btn.dataset.hint||''):fallback;
};});
})();`}} />
        </Shell>
    );
}

function renderSourcesPage(sources: Row[], budget: number) {
    const completedHours = new Map<number, string[]>();
    const pendingHours = new Map<number, string[]>();
    const today = shanghaiCalendarParts(nowSeconds()).date;
    const markHour = (target: Map<number, string[]>, value: unknown, label: string) => {
        const ts = Number(value ?? 0);
        if (!(ts > 0)) return;
        const parts = shanghaiCalendarParts(ts);
        if (parts.date !== today) return;
        const list = target.get(parts.hour) ?? [];
        if (!list.includes(label)) list.push(label);
        target.set(parts.hour, list);
    };
    for (const source of sources) {
        if (Number(source.enabled) !== 1 || !(Number(source.refresh_minutes ?? 0) > 0)) continue;
        const label = String(source.name ?? '?').trim().slice(0, 1).toUpperCase() || '·';
        markHour(completedHours, source.last_fetch_at, label);
        markHour(pendingHours, source.next_due_at, label);
    }
    return (
        <Shell title="订阅源" active="sources">
            <h1>订阅源</h1>
            <p class="lead">机场订阅和自建节点都从这里进来。今天的自动刷新预计 {Math.round(budget * 10) / 10} 次，预算上限 24 次/天，超出只是顺延，不会拦截保存。{budget > 20 && budget <= 24 && <span class="warn">已接近 24 次预算上限，部分刷新可能顺延。</span>}{budget > 24 && <span class="warn">已超出预算，Cron 仍按每小时 1 个源顺延执行。</span>}</p>
            <div class="card">
                <strong>今天的自动刷新</strong>
                <div class="row" style="margin-top:8px;flex-wrap:nowrap;overflow-x:auto">
                    {Array.from({ length: 24 }, (_, hour) => (
                        <span key={hour} title={`${hour}:00`} style={`flex:1;min-width:26px;height:36px;display:flex;align-items:center;justify-content:center;border-radius:4px;font-size:13px;font-weight:700;${completedHours.has(hour) ? 'background:#2A3137;color:#fff' : pendingHours.has(hour) ? 'background:#F8C800;color:#1A2127' : 'background:#E1E5E7;color:#56616A'}`}>{completedHours.get(hour)?.join('') ?? pendingHours.get(hour)?.join('') ?? hour}</span>
                    ))}
                </div>
                <p class="sub" style="margin:6px 0 0">深色为今天已完成，黄色为今天待刷新；Cron 每小时最多刷新 1 个到期源。</p>
            </div>
            <div class="card">
                <h3 style="margin-top:0">添加订阅源</h3>
                <div class="row">
                    <div><label>名称</label><input id="srcName" placeholder="例如 Home-Edge" /></div>
                    <div><label>类型</label><select id="srcKind"><option value="airport">机场订阅 URL</option><option value="self">自建节点文本</option></select></div>
                    <div><label>自动刷新（分钟，0=仅手动）</label><input id="srcRefresh" type="number" value="360" /></div>
                </div>
                <label>机场订阅地址 / 自建节点文本（不要填裸 IP 或内网地址）</label>
                <textarea id="srcPayload" rows={4} placeholder="https://… 或 ss://… 每行一个节点"></textarea>
                <p id="srcMsg"></p>
                <button class="btn yellow" id="addSourceBtn" type="button">保存并刷新一次</button>
            </div>
            <table class="t src-desktop">
                <thead><tr><th>名称</th><th>状态</th><th>节点</th><th>本期用量</th><th>刷新</th><th>操作</th></tr></thead>
                <tbody>
                    {sources.map(source => (
                        <tr>
                            <td><a href={`/admin/sources/${source.id}`}><strong>{String(source.name)}</strong></a><div class="sub">{source.kind === 'self' ? '自建节点' : '机场订阅'}</div></td>
                            <td>{source.status === 'pending_review' ? <span class="warn">有毒快照待确认</span> : Number(source.enabled) !== 1 ? <span class="err">已停用</span> : source.last_status === 'error' ? <span class="err">刷新失败</span> : <span class="ok">正常</span>}<div class="sub">{String(source.last_error ?? '')}</div></td>
                            <td class="num">{Number(source.node_count ?? 0)} 个</td>
                            <td>{trafficText(source)}{source.traffic_stale_at ? <div class="warn">用量已过期，保留上次值</div> : null}</td>
                            <td>{Number(source.refresh_minutes ?? 0) > 0 ? `每 ${Number(source.refresh_minutes)} 分钟` : '仅手动'}<div class="sub">下次 {fmtTime(source.next_due_at)}</div></td>
                            <td style="white-space:nowrap"><a class="btn small ghost" href={`/admin/sources/${source.id}`}>编辑</a>{' '}<button class="btn small ghost refresh-btn" data-id={String(source.id)} type="button">刷新</button>{' '}<button class="btn small danger src-del" data-id={String(source.id)} type="button">删除</button></td>
                        </tr>
                    ))}
                    {sources.length === 0 && <tr><td colspan={6} class="sub">还没有订阅源，先在上方添加。</td></tr>}
                </tbody>
            </table>
            <div class="src-mobile" aria-label="订阅源列表">
                {sources.map(source => (
                    <article class="src-card" data-mobile-source={String(source.id)}>
                        <div class="src-card-head">
                            <div style="min-width:0;flex:1 1 130px">
                                <a href={`/admin/sources/${source.id}`}><strong>{String(source.name)}</strong></a>
                                <div class="sub">{source.kind === 'self' ? '自建节点' : '机场订阅'} · {Number(source.node_count ?? 0)} 个节点</div>
                            </div>
                            <div class="src-actions">
                                <a class="btn small ghost" href={`/admin/sources/${source.id}`}>编辑</a>
                                <button class="btn small ghost refresh-btn" data-id={String(source.id)} type="button">刷新</button>
                                <button class="btn small danger src-del" data-id={String(source.id)} type="button">删除</button>
                            </div>
                        </div>
                        <div class="src-meta">
                            <div>状态：{source.status === 'pending_review' ? <span class="warn">有毒快照待确认</span> : Number(source.enabled) !== 1 ? <span class="err">已停用</span> : source.last_status === 'error' ? <span class="err">刷新失败</span> : <span class="ok">正常</span>}{source.last_error ? <div class="sub">{String(source.last_error)}</div> : null}</div>
                            <div>本期用量：{trafficText(source)}{source.traffic_stale_at ? <div class="warn">用量已过期，保留上次值</div> : null}</div>
                            <div>刷新：{Number(source.refresh_minutes ?? 0) > 0 ? `每 ${Number(source.refresh_minutes)} 分钟` : '仅手动'}</div>
                            <div>下次：{fmtTime(source.next_due_at)}</div>
                        </div>
                    </article>
                ))}
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
document.getElementById('addSourceBtn').onclick=async()=>{const m=document.getElementById('srcMsg');try{const j=await api('/admin/api/sources',{method:'POST',body:JSON.stringify({name:document.getElementById('srcName').value,kind:document.getElementById('srcKind').value,payload:document.getElementById('srcPayload').value,refreshMinutes:Number(document.getElementById('srcRefresh').value||0)})});m.innerHTML='<span class=ok>已保存，刷新结果：'+esc(j.refresh.status)+(j.refresh.nodeCount!==undefined?'，'+j.refresh.nodeCount+' 个节点':'')+(j.refresh.error?'，'+esc(j.refresh.error):'')+'</span>'+(j.overBudget?' <span class=warn>今日预计 '+j.dailyBudget+' 次，已超 24 次预算，将顺延。</span>':'');setTimeout(()=>location.reload(),900)}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
document.getElementById('srcKind').onchange=e=>{document.getElementById('srcRefresh').value=e.target.value==='self'?'0':'360'};
document.querySelectorAll('.refresh-btn').forEach(b=>b.onclick=async()=>{b.disabled=true;try{const j=await api('/admin/api/sources/'+b.dataset.id+'/refresh',{method:'POST',body:'{}'});location.reload()}catch(e){alert(e.message);b.disabled=false}});
document.querySelectorAll('.src-del').forEach(b=>b.onclick=async()=>{if(!confirm('确定删除这个订阅源？其节点将不再进入任何出口。'))return;try{await api('/admin/api/sources/'+b.dataset.id,{method:'DELETE'});location.reload()}catch(e){alert(e.message)}});
`}} />
        </Shell>
    );
}

function renderSourceDetailPage(source: Row) {
    let nodes: NormalizedNode[] = [];
    try { nodes = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : []; } catch { nodes = []; }
    let diffText = '';
    try { diffText = source.pending_diff_summary ? JSON.stringify(JSON.parse(String(source.pending_diff_summary)), null, 2) : ''; } catch { diffText = ''; }
    const isPending = source.status === 'pending_review';
    return (
        <Shell title={String(source.name)} active="sources">
            <div class="page-head">
                <div>
                    <p style="margin:0 0 6px"><a href="/admin/sources">← 返回订阅源</a></p>
                    <h1>{String(source.name)}</h1>
                    <p class="lead">{source.kind === 'self' ? '自建节点' : '机场订阅'} · {Number(source.node_count ?? 0)} 个节点 · 用量 {trafficText(source)}</p>
                </div>
                <div class="page-actions">
                    <a class="btn ghost" href="/admin/sources">返回列表</a>
                    <button class="btn yellow" id="jumpSaveOps" type="button" disabled={isPending}>保存规则</button>
                </div>
            </div>
            <input type="hidden" id="srcVersion" value={String(source.version ?? 1)} />
            <input type="hidden" id="opsVersion" value={String(source.ops_version ?? 1)} />
            <input type="hidden" id="pendingSnapshotHash" value={isPending ? String(source.pending_snapshot_hash ?? '') : ''} />
            <input type="hidden" id="pendingOpsVersion" value={isPending ? String(source.pending_ops_version ?? source.ops_version ?? 0) : ''} />
            {isPending && (
                <div class="card">
                    <h3 style="margin-top:0" class="warn">有毒快照待确认</h3>
                    <p>新快照与上次可用节点差异过大，旧节点已冻结保留。请对照差异后再决定接受或丢弃；用量信息仍会继续更新。</p>
                    <pre class="code">{diffText}</pre>
                    <div class="row">
                        <button class="btn yellow" id="acceptBtn" type="button">接受新快照</button>
                        <button class="btn ghost" id="discardBtn" type="button">丢弃，保留旧节点</button>
                    </div>
                </div>
            )}
            <div class="seg-tabs">
                <button class="seg-tab" data-tab="conn" type="button">连接与刷新</button>
                <button class="seg-tab on" data-tab="ops" type="button">处理规则</button>
                <button class="seg-tab" data-tab="nodes" type="button">节点（{nodes.length}）</button>
            </div>
            <div class="seg-panel" data-tab="conn">
                <div class="card" style="max-width:640px">
                    <h3 style="margin-top:0">连接与刷新</h3>
                    <label>名称</label><input id="editName" value={String(source.name)} />
                    <label>自动刷新间隔（分钟，0=仅手动）</label><input id="editRefresh" type="number" value={String(source.refresh_minutes ?? 0)} />
                    <label>启用状态</label>
                    <select id="editEnabled"><option value="1" selected={Number(source.enabled) === 1}>启用</option><option value="0" selected={Number(source.enabled) !== 1}>停用</option></select>
                    <div class="row" style="margin-top:12px">
                        <button class="btn" id="saveConnBtn" type="button">保存连接设置</button>
                        <button class="btn ghost" id="refreshBtn" type="button">立即刷新</button>
                    </div>
                    <p id="connMsg"></p>
                </div>
            </div>
            <div class="seg-panel on" data-tab="ops">
                <div class="rules-layout">
                    <div class="rules-edit">
                        <div class="card">
                            <h3 style="margin-top:0">从上到下依次执行</h3>
                            <p class="sub">只在刷新或保存时计算，不影响客户端拉取速度。正则非法会在保存时被拦下。{isPending && <span class="warn">有待确认快照时先接受或丢弃，再改处理规则。</span>}</p>
                            <div class="row" style="margin-bottom:8px">
                                <button class="btn small ghost preset-op" data-op="exclude" type="button" disabled={isPending}>排除节点</button>
                                <button class="btn small ghost preset-op" data-op="include" type="button" disabled={isPending}>只保留匹配</button>
                                <button class="btn small ghost preset-op" data-op="replace" type="button" disabled={isPending}>替换名称</button>
                                <button class="btn small ghost preset-op" data-op="badge" type="button" disabled={isPending}>添加地区标识</button>
                                <button class="btn small ghost preset-op" data-op="rename" type="button" disabled={isPending}>模板改名</button>
                                <button class="btn small ghost preset-op" data-op="remove_flag" type="button" disabled={isPending}>去除国旗</button>
                                <button class="btn small ghost preset-op" data-op="sort" type="button" disabled={isPending}>按名称排序</button>
                                <button class="btn small ghost preset-op" data-op="dedupe" type="button" disabled={isPending}>去重</button>
                            </div>
                            <div id="opsVisual" class="ops-visual"></div>
                            <label style="margin-top:8px">高级 JSON（与可视化编辑同步）</label>
                            <textarea id="opsJson" rows={12} disabled={isPending} style="font-family:ui-monospace,Menlo,monospace;font-size:13px">{String(source.ops_json ?? '[]')}</textarea>
                            <div class="row" style="margin-top:10px">
                                <button class="btn" id="saveOpsBtn" type="button" disabled={isPending}>保存规则并重算</button>
                            </div>
                            <p id="opsMsg"></p>
                        </div>
                    </div>
                    <div class="rules-result">
                        <div class="rules-result-head">
                            <div><h2>处理结果</h2><span class="sub" id="ruleSummary">加载节点中…</span></div>
                            <label style="color:#fff;display:flex;align-items:center;gap:8px;margin:0"><input type="checkbox" id="onlyChanged" style="width:auto" /> 只看有变化的</label>
                        </div>
                        <div class="rules-table" id="ruleRows"></div>
                        <div class="rules-impact"><strong>保存后的影响</strong><div id="ruleImpact" class="sub" style="margin-top:6px">加载中…</div></div>
                    </div>
                </div>
            </div>
            <div class="seg-panel" data-tab="nodes">
                <div class="card">
                    <h3 style="margin-top:0">节点（{nodes.length}）</h3>
                    <table class="t"><thead><tr><th>名称</th><th>地区</th><th>协议</th></tr></thead><tbody>
                        {nodes.map(node => <tr><td>{node.name}</td><td><CountryBadge code={node.country} /></td><td>{String(node.proxy.type ?? '')}</td></tr>)}
                        {nodes.length === 0 && <tr><td colspan={3} class="sub">暂无节点，先刷新一次。</td></tr>}
                    </tbody></table>
                </div>
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const id=${Number(source.id)};
document.querySelectorAll('.seg-tab').forEach(b=>b.onclick=()=>{document.querySelectorAll('.seg-tab').forEach(x=>x.classList.toggle('on',x===b));document.querySelectorAll('.seg-panel').forEach(p=>p.classList.toggle('on',p.dataset.tab===b.dataset.tab))});
async function saveConn(){const m=document.getElementById('connMsg');try{const j=await api('/admin/api/sources/'+id,{method:'PUT',body:JSON.stringify({version:Number(document.getElementById('srcVersion').value||1),name:document.getElementById('editName').value,refreshMinutes:Number(document.getElementById('editRefresh').value||0),enabled:document.getElementById('editEnabled').value==='1'})});document.getElementById('srcVersion').value=String(j.source.version);if(j.source.status==='pending_review'){m.innerHTML='<span class=warn>已保存；算子重算差异过大，待确认快照</span>';setTimeout(()=>location.reload(),1000)}else m.innerHTML='<span class=ok>已保存</span>'}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}}
document.getElementById('saveConnBtn').onclick=saveConn;
document.getElementById('refreshBtn').onclick=async()=>{try{const j=await api('/admin/api/sources/'+id+'/refresh',{method:'POST',body:'{}'});location.reload()}catch(e){alert(e.message)}};
const opLabels={filter_exclude:'排除节点',filter_include:'只保留匹配',regex_replace:'替换名称',rename_template:'模板改名',region_badge:'添加地区标识',remove_flag:'去除国旗',sort:'排序',dedupe:'去重'};
const presets={exclude:{op:'filter_exclude',pattern:'官网|剩余流量|过期'},include:{op:'filter_include',pattern:''},replace:{op:'regex_replace',pattern:'\\\\s*·\\\\s*IEPL|\\\\s*\\\\d+\\\\.\\\\d+x',replacement:''},badge:{op:'region_badge'},rename:{op:'rename_template',template:'{name}'},remove_flag:{op:'remove_flag'},sort:{op:'sort',field:'name',order:'asc'},dedupe:{op:'dedupe'}};
const opsTa=document.getElementById('opsJson');const opsVisual=document.getElementById('opsVisual');const opsLocked=${isPending ? 'true' : 'false'};let currentOps=[];
function clonePreset(key){return JSON.parse(JSON.stringify(presets[key]))}
function opFieldHtml(op,i){const dis=opsLocked?' disabled':'';const idx=String(i);const v=x=>esc(String(x??''));
if(op.op==='filter_exclude'||op.op==='filter_include')return '<label style="margin-top:8px">匹配内容（支持正则）<input data-op-index="'+idx+'" data-field="pattern" value="'+v(op.pattern??op.value??'')+'"'+dis+'></label>';
if(op.op==='regex_replace')return '<label style="margin-top:8px">匹配正则<input data-op-index="'+idx+'" data-field="pattern" value="'+v(op.pattern)+'"'+dis+'></label><label style="margin-top:8px">替换为<input data-op-index="'+idx+'" data-field="replacement" value="'+v(op.replacement)+'"'+dis+'></label>';
if(op.op==='rename_template')return '<label style="margin-top:8px">名称模板（{name} / {country} / {proto}）<input data-op-index="'+idx+'" data-field="template" value="'+v(op.template??'{name}')+'"'+dis+'></label>';
if(op.op==='region_badge')return '<label style="margin-top:8px">地区标识（留空使用国家码）<input data-op-index="'+idx+'" data-field="value" value="'+v(op.value??op.template??'')+'"'+dis+'></label>';
if(op.op==='sort')return '<div class="row"><div><label>排序字段<select data-op-index="'+idx+'" data-field="field"'+dis+'><option value="name"'+(op.field!=='country'?' selected':'')+'>名称</option><option value="country"'+(op.field==='country'?' selected':'')+'>地区</option></select></label></div><div><label>方向<select data-op-index="'+idx+'" data-field="order"'+dis+'><option value="asc"'+(op.order!=='desc'?' selected':'')+'>升序</option><option value="desc"'+(op.order==='desc'?' selected':'')+'>降序</option></select></label></div></div>';
return '<p class="sub" style="margin:6px 0 0">无需额外参数</p>'}
function renderVisualOps(){if(!opsVisual)return;if(!currentOps.length){opsVisual.innerHTML='<p class="sub">暂无规则，点击上方按钮添加。</p>';return}const dis=opsLocked?' disabled':'';opsVisual.innerHTML=currentOps.map((op,i)=>'<div class="rule-item" data-op-index="'+i+'"><div class="row" style="justify-content:space-between;align-items:center"><strong>'+(i+1)+'. '+esc(opLabels[op.op]||op.op||'规则')+'</strong><label style="margin:0;color:var(--ink);display:flex;align-items:center;gap:6px"><input type="checkbox" data-op-index="'+i+'" data-field="enabled"'+(op.enabled===false?'':' checked')+dis+' style="width:auto"> 启用</label></div>'+opFieldHtml(op,i)+'<div class="row" style="margin-top:8px"><button type="button" class="link-btn op-move" data-index="'+i+'" data-dir="-1"'+dis+'>上移</button><button type="button" class="link-btn op-move" data-index="'+i+'" data-dir="1"'+dis+'>下移</button><button type="button" class="link-btn danger op-del" data-index="'+i+'"'+dis+' style="margin-left:auto">移除规则</button></div></div>').join('')}
function loadVisualOps(){if(!opsTa)return;try{const parsed=JSON.parse(opsTa.value||'[]');currentOps=Array.isArray(parsed)?parsed:[]}catch{currentOps=[]}renderVisualOps()}
document.querySelectorAll('.preset-op').forEach(b=>b.onclick=()=>{if(!opsTa||opsTa.disabled)return;const op=clonePreset(b.dataset.op);if(!op)return;currentOps.push(op);opsTa.value=JSON.stringify(currentOps,null,2);renderVisualOps();scheduleRulesPreview()});
if(opsVisual){const applyField=t=>{const idx=Number(t.dataset.opIndex);if(!Number.isInteger(idx)||!currentOps[idx]||opsLocked)return;const field=t.dataset.field;if(!field)return;if(t.type==='checkbox')currentOps[idx][field]=t.checked;else{currentOps[idx][field]=t.value;if(field==='pattern'&&(currentOps[idx].op==='filter_exclude'||currentOps[idx].op==='filter_include'))delete currentOps[idx].value}opsTa.value=JSON.stringify(currentOps,null,2);scheduleRulesPreview()};opsVisual.addEventListener('input',e=>applyField(e.target));opsVisual.addEventListener('change',e=>applyField(e.target));opsVisual.addEventListener('click',e=>{const btn=e.target.closest('button');if(!btn||opsLocked)return;const idx=Number(btn.dataset.index);if(!Number.isInteger(idx)||!currentOps[idx])return;if(btn.classList.contains('op-del'))currentOps.splice(idx,1);else if(btn.classList.contains('op-move')){const next=idx+Number(btn.dataset.dir);if(next<0||next>=currentOps.length)return;[currentOps[idx],currentOps[next]]=[currentOps[next],currentOps[idx]]}else return;opsTa.value=JSON.stringify(currentOps,null,2);renderVisualOps();scheduleRulesPreview()})}
loadVisualOps();
document.getElementById('saveOpsBtn').onclick=async()=>{const m=document.getElementById('opsMsg');try{const ops=JSON.parse(document.getElementById('opsJson').value||'[]');const j=await api('/admin/api/sources/'+id+'/operators',{method:'PUT',body:JSON.stringify({operators:ops,expectedOpsVersion:Number(document.getElementById('opsVersion').value||1)})});let msg='规则已保存（版本 '+j.opsVersion+'）';let cls='ok';if(j.refreshStatus==='refreshed')msg+='，已重算';else if(j.refreshStatus==='pending_review'){cls='warn';msg+='，新快照差异过大，待确认'}else if(j.refreshStatus==='skipped_disabled'){cls='warn';msg+='，源已停用未重算'}else if(j.refreshStatus==='saved_refresh_failed'){cls='warn';msg+='，重算失败，请稍后重试'}m.innerHTML='<span class='+cls+'>'+esc(msg)+'</span>';setTimeout(()=>location.reload(),j.refreshStatus==='pending_review'?1200:900)}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
const jumpSave=document.getElementById('jumpSaveOps');if(jumpSave)jumpSave.onclick=()=>document.getElementById('saveOpsBtn').click();
const acceptBtn=document.getElementById('acceptBtn');if(acceptBtn)acceptBtn.onclick=async()=>{try{await api('/admin/api/sources/'+id+'/accept-pending',{method:'POST',body:JSON.stringify({expectedOpsVersion:Number(document.getElementById('pendingOpsVersion').value||0),expectedSnapshotHash:document.getElementById('pendingSnapshotHash').value})});location.reload()}catch(e){alert(e.message)}};
const discardBtn=document.getElementById('discardBtn');if(discardBtn)discardBtn.onclick=async()=>{try{await api('/admin/api/sources/'+id+'/discard-pending',{method:'POST',body:JSON.stringify({expectedOpsVersion:Number(document.getElementById('pendingOpsVersion').value||0),expectedSnapshotHash:document.getElementById('pendingSnapshotHash').value})});location.reload()}catch(e){alert(e.message)}};
let sourceOutputs=[];let previewSeq=0;let previewTimer=null;
async function renderRulesPreview(){const ta=document.getElementById('opsJson');const summary=document.getElementById('ruleSummary');const box=document.getElementById('ruleRows');const impact=document.getElementById('ruleImpact');if(!ta||!summary||!box||!impact)return;let ops=[];try{const parsed=JSON.parse(ta.value||'[]');if(!Array.isArray(parsed))throw new Error('必须为 JSON 数组');ops=parsed}catch(e){summary.textContent='规则 JSON 格式有误';box.innerHTML='<div class="rules-row"><span class="raw">'+esc(e.message)+'</span><span class="out"></span></div>';return}
const seq=++previewSeq;try{const j=await api('/admin/api/sources/'+id+'/operators/preview',{method:'POST',body:JSON.stringify({operators:ops})});if(seq!==previewSeq)return;const rows=Array.isArray(j.rows)?j.rows:[];summary.textContent='保留 '+j.keptCount+' 个，过滤 '+j.droppedCount+' 个，改名 '+j.renamedCount+' 个';const only=document.getElementById('onlyChanged')?.checked;const visible=rows.filter(r=>!only||!r.keep||r.name!==r.raw);box.innerHTML=visible.length?visible.map(r=>'<div class="rules-row"><span class="raw">'+esc(r.raw)+'</span><span class="out'+(r.keep?'':' gone')+'">'+(r.keep?esc(r.name):'已过滤')+'</span></div>').join(''):'<div class="rules-row"><span class="raw">'+(only?'没有变化的节点':'暂无节点')+'</span><span class="out"></span></div>';const affected=sourceOutputs.filter(o=>{try{const sel=JSON.parse(o.selection_json||'{}');return Array.isArray(sel.sources)&&sel.sources.map(Number).includes(id)}catch{return false}});const names=affected.map(o=>String(o.name));let text=names.length?('保存后会影响 '+names.length+' 个出口：'+names.join('、')+'。'):'还没有出口引用这个源。';if(names.length&&j.keptCount===0)text+=' 处理结果没有可用节点，这些出口将无法下发。';impact.textContent=text}catch(e){if(seq!==previewSeq)return;summary.textContent=e.message;box.innerHTML='<div class="rules-row"><span class="raw">'+esc(e.message)+'</span><span class="out"></span></div>'}}
function scheduleRulesPreview(){if(previewTimer)clearTimeout(previewTimer);previewTimer=setTimeout(renderRulesPreview,220)}
api('/admin/api/outputs').then(oj=>{sourceOutputs=Array.isArray(oj.outputs)?oj.outputs:[];renderRulesPreview()}).catch(e=>{const summary=document.getElementById('ruleSummary');if(summary)summary.textContent=e.message});
opsTa?.addEventListener('input',()=>{try{const parsed=JSON.parse(opsTa.value||'[]');if(Array.isArray(parsed)){currentOps=parsed;renderVisualOps()}}catch{}});
document.getElementById('opsJson')?.addEventListener('input',scheduleRulesPreview);document.getElementById('onlyChanged')?.addEventListener('change',renderRulesPreview);
`}} />
        </Shell>
    );
}

function renderTemplatesPage(templates: Row[]) {
    return (
        <Shell title="策略模板" active="templates">
            <div class="page-head">
                <div>
                    <h1>策略模板</h1>
                    <p class="lead">决定客户端里有哪些分组、流量默认怎么走。多个出口可以共用一个模板。</p>
                </div>
                <button class="btn ghost" id="tplNewBtn" type="button">新建模板</button>
            </div>
            <div class="tpl-grid" role="group" aria-label="选择模板">
                {templates.map(t => (
                    <div style="position:relative">
                        <button class={`tpl-card${Number(t.is_default) === 1 ? ' on' : ''}`} data-id={String(t.id)} type="button">
                            <strong>{String(t.name)}{Number(t.is_default) === 1 ? '（默认）' : ''}</strong>
                            <span>{String(t.base_preset)} · {Number(t.group_by_country) === 1 ? '按国家分组' : '平铺'} · v{Number(t.version)}</span>
                        </button>
                        <button class="tpl-del link-btn danger" data-id={String(t.id)} type="button" style="min-height:32px;font-size:13px;position:absolute;right:12px;bottom:10px">删除</button>
                    </div>
                ))}
            </div>
            {templates.length === 0 && <p class="sub">还没有模板，点“新建模板”开始。</p>}
            <div class="tpl-layout">
                <section class="tpl-edit card">
                    <h3 style="margin-top:0" id="tplFormTitle">编辑模板</h3>
                    <input type="hidden" id="tplId" />
                    <input type="hidden" id="tplVersion" />
                    <label>模板名称</label><input id="tplName" />
                    <label>规则范围</label>
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
                        <label style="display:flex;gap:8px;align-items:center;border:1px solid var(--edge);border-radius:6px;padding:10px 12px;color:var(--ink);cursor:pointer"><input type="radio" name="tplPreset" value="minimal" style="width:auto" /> <span><strong>精简</strong><br /><span class="sub">国内、私有、其余</span></span></label>
                        <label style="display:flex;gap:8px;align-items:center;border:1px solid var(--edge);border-radius:6px;padding:10px 12px;color:var(--ink);cursor:pointer"><input type="radio" name="tplPreset" value="balanced" checked style="width:auto" /> <span><strong>均衡</strong><br /><span class="sub">再加常用服务</span></span></label>
                        <label style="display:flex;gap:8px;align-items:center;border:1px solid var(--edge);border-radius:6px;padding:10px 12px;color:var(--ink);cursor:pointer"><input type="radio" name="tplPreset" value="comprehensive" style="width:auto" /> <span><strong>完整</strong><br /><span class="sub">全部内置规则</span></span></label>
                    </div>
                    <label style="display:flex;align-items:center;gap:8px;color:var(--ink)"><input type="checkbox" id="tplAuto" checked style="width:auto" /> 自动选择延迟最低的节点</label>
                    <label style="display:flex;align-items:center;gap:8px;color:var(--ink)"><input type="checkbox" id="tplCountry" checked style="width:auto" /> 按国家或地区分组</label>
                    <label style="display:flex;align-items:center;gap:8px;color:var(--ink)"><input type="checkbox" id="tplDefault" style="width:auto" /> 设为默认模板</label>
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px">
                        <h4 style="margin:0">自定义分组</h4>
                        <button class="link-btn" id="tplModeToggle" type="button">切换 JSON</button>
                    </div>
                    <div id="tplCustomForm"></div>
                    <div id="tplJsonBox" style="display:none">
                        <label>customRules JSON（JSON 数组，支持 default 指定首选成员）</label>
                        <textarea id="tplRules" rows={7} style="font-family:ui-monospace,Menlo,monospace;font-size:13px">[]</textarea>
                    </div>
                    <div class="row" style="margin-top:12px">
                        <button class="btn yellow" id="tplSave" type="button">保存模板</button>
                        <button class="btn ghost" id="tplPreviewBtn" type="button">预览分组</button>
                    </div>
                    <p id="tplMsg"></p>
                </section>
                <section class="tpl-preview">
                    <h2>客户端里会看到</h2>
                    <p class="sub" id="tplPreviewMeta">加载预览中…</p>
                    <div id="tplPreview"></div>
                </section>
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const templates=${JSON.stringify(templates)};
const tplRulesTa=document.getElementById('tplRules');const tplCustomForm=document.getElementById('tplCustomForm');const tplJsonBox=document.getElementById('tplJsonBox');const tplModeToggle=document.getElementById('tplModeToggle');
let tplCustomRules=[];let tplJsonMode=false;
function splitRuleList(v){return String(v||'').split(/[，,]/).map(x=>x.trim()).filter(Boolean)}
function joinRuleList(v){return Array.isArray(v)?v.map(String).join(', '):''}
function parseRulesText(text){try{const parsed=JSON.parse(text||'[]');return Array.isArray(parsed)?parsed:null}catch{return null}}
function renderCustomRules(){if(!tplCustomForm)return;if(!tplCustomRules.length){tplCustomForm.innerHTML='<p class="sub">暂无自定义分组。</p><button class="btn small ghost" type="button" id="tplAddRule">添加分组</button>';return}
const rows=tplCustomRules.map((rule,i)=>{const def=String(rule.default??'');const custom=def&&def!=='DIRECT'&&def!=='REJECT'?'<option value="'+esc(def)+'" selected>'+esc(def)+'</option>':'';return '<div class="rule-item" data-rule-index="'+i+'"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;align-items:end"><label>名称<input data-rule-index="'+i+'" data-field="name" value="'+esc(String(rule.name??''))+'"></label><label>规则集（逗号分隔）<input data-rule-index="'+i+'" data-field="site" value="'+esc(joinRuleList(rule.site))+'"></label><label>域名后缀（逗号分隔）<input data-rule-index="'+i+'" data-field="domain_suffix" value="'+esc(joinRuleList(rule.domain_suffix))+'"></label><label>默认走向<select data-rule-index="'+i+'" data-field="default"><option value="">跟随节点选择</option><option value="DIRECT"'+(def==='DIRECT'?' selected':'')+'>直连</option><option value="REJECT"'+(def==='REJECT'?' selected':'')+'>拦截</option>'+custom+'</select></label><button type="button" class="link-btn danger tpl-rule-del" data-rule-index="'+i+'">移除</button></div></div>'}).join('');
tplCustomForm.innerHTML=rows+'<button class="btn small ghost" type="button" id="tplAddRule">添加分组</button>'}
function setRulesText(text){tplRulesTa.value=text||'[]';tplCustomRules=parseRulesText(tplRulesTa.value)||[];renderCustomRules()}
function syncRulesFromForm(){tplRulesTa.value=JSON.stringify(tplCustomRules,null,2);schedulePreview()}
function presetValue(){const r=document.querySelector('input[name=tplPreset]:checked');return r?r.value:'balanced'}
function setPreset(v){document.querySelectorAll('input[name=tplPreset]').forEach(r=>r.checked=r.value===v)}
function markPicked(id){document.querySelectorAll('.tpl-card').forEach(b=>b.classList.toggle('on',b.dataset.id===String(id)))}
function fillTemplate(t){if(!t)return;document.getElementById('tplId').value=t.id;document.getElementById('tplVersion').value=t.version;document.getElementById('tplName').value=t.name;setPreset(t.base_preset);document.getElementById('tplCountry').checked=Number(t.group_by_country)===1;document.getElementById('tplAuto').checked=Number(t.auto_select)===1;document.getElementById('tplDefault').checked=Number(t.is_default)===1;setRulesText(t.custom_rules_json||'[]');document.getElementById('tplFormTitle').textContent='编辑模板';markPicked(t.id);renderTemplatePreview()}
document.querySelectorAll('.tpl-card').forEach(b=>b.onclick=()=>fillTemplate(templates.find(x=>String(x.id)===b.dataset.id)));
document.getElementById('tplNewBtn').onclick=()=>{document.getElementById('tplId').value='';document.getElementById('tplVersion').value='';document.getElementById('tplName').value='';setPreset('balanced');document.getElementById('tplCountry').checked=true;document.getElementById('tplAuto').checked=true;document.getElementById('tplDefault').checked=false;setRulesText('[]');document.getElementById('tplFormTitle').textContent='新建模板';markPicked('');renderTemplatePreview()};
document.querySelectorAll('.tpl-del').forEach(b=>b.onclick=async()=>{if(!confirm('确定删除这个模板？'))return;try{await api('/admin/api/templates/'+b.dataset.id,{method:'DELETE'});location.reload()}catch(e){alert(e.message)}});
function tplBody(){return {name:document.getElementById('tplName').value.trim(),base_preset:presetValue(),group_by_country:document.getElementById('tplCountry').checked,auto_select:document.getElementById('tplAuto').checked,is_default:document.getElementById('tplDefault').checked,custom_rules_json:document.getElementById('tplRules').value.trim()||'[]'}}
document.getElementById('tplSave').onclick=async()=>{const m=document.getElementById('tplMsg');try{const id=document.getElementById('tplId').value;if(id){await api('/admin/api/templates/'+id,{method:'PUT',body:JSON.stringify({...tplBody(),version:Number(document.getElementById('tplVersion').value||1)})})}else{await api('/admin/api/templates',{method:'POST',body:JSON.stringify(tplBody())})}location.reload()}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
let tplPreviewTimer=null;
async function renderTemplatePreview(){const box=document.getElementById('tplPreview');const meta=document.getElementById('tplPreviewMeta');if(!box||!meta)return;try{const j=await api('/admin/api/templates/preview',{method:'POST',body:JSON.stringify({...tplBody(),templateId:document.getElementById('tplId').value?Number(document.getElementById('tplId').value):undefined})});meta.textContent='共 '+j.groups.length+' 个分组，用 '+j.nodeCount+' 个节点预览';box.innerHTML=j.groups.map(g=>'<div class="tpl-preview-row"><span>'+esc(g.name)+'</span><span>'+g.members.length+' 个</span></div>').join('')}catch(e){meta.textContent='预览失败';box.innerHTML='<p class=err>'+esc(e.message)+'</p>'}}
function schedulePreview(){if(tplPreviewTimer)clearTimeout(tplPreviewTimer);tplPreviewTimer=setTimeout(renderTemplatePreview,250)}
document.getElementById('tplPreviewBtn').onclick=renderTemplatePreview;
if(tplModeToggle)tplModeToggle.onclick=()=>{tplJsonMode=!tplJsonMode;if(tplJsonMode){tplRulesTa.value=JSON.stringify(tplCustomRules,null,2);tplJsonBox.style.display='';tplCustomForm.style.display='none';tplModeToggle.textContent='返回表单'}else{const parsed=parseRulesText(tplRulesTa.value);if(parsed){tplCustomRules=parsed;renderCustomRules()}tplJsonBox.style.display='none';tplCustomForm.style.display='';tplModeToggle.textContent='切换 JSON';schedulePreview()}};
if(tplCustomForm){const editForm=e=>{const t=e.target;const idx=Number(t.dataset.ruleIndex);if(!Number.isInteger(idx)||!tplCustomRules[idx])return;const field=t.dataset.field;if(!field)return;if(field==='site'||field==='domain_suffix')tplCustomRules[idx][field]=splitRuleList(t.value);else tplCustomRules[idx][field]=t.value;syncRulesFromForm()};tplCustomForm.addEventListener('input',editForm);tplCustomForm.addEventListener('change',editForm);tplCustomForm.addEventListener('click',e=>{if(e.target.id==='tplAddRule'){tplCustomRules.push({name:'',site:[],domain_suffix:[],default:''});syncRulesFromForm();renderCustomRules();return}const btn=e.target.closest('.tpl-rule-del');if(!btn)return;const idx=Number(btn.dataset.ruleIndex);if(!Number.isInteger(idx))return;tplCustomRules.splice(idx,1);syncRulesFromForm();renderCustomRules()})}
tplRulesTa.addEventListener('input',()=>{const parsed=parseRulesText(tplRulesTa.value);if(parsed){tplCustomRules=parsed;if(!tplJsonMode)renderCustomRules()}schedulePreview()});
['tplName','tplAuto','tplCountry','tplDefault'].forEach(id=>document.getElementById(id).addEventListener('input',schedulePreview));
document.querySelectorAll('input[name=tplPreset]').forEach(r=>r.addEventListener('change',schedulePreview));
const initial=templates.find(x=>Number(x.is_default)===1)||templates[0];if(initial)fillTemplate(initial);else{setRulesText('[]');renderTemplatePreview()}
`}} />
        </Shell>
    );
}

function renderOutputsPage(outputs: Row[], statuses: Map<number, OutputDiagnosis>, sources: Row[]) {
    const sourceNames = new Map(sources.map(source => [Number(source.id), String(source.name)]));
    return (
        <Shell title="订阅出口" active="outputs">
            <div class="page-head">
                <div>
                    <h1>订阅出口</h1>
                    <p class="lead">每个出口对应一条客户端订阅链接。</p>
                </div>
                <a class="btn yellow" href="/admin/outputs/new">新建出口</a>
            </div>
            <div class="out-list" aria-label="出口列表">
                <div class="out-inner">
                    <div class="out-head"><span>名称</span><span>状态</span><span>节点</span><span>限额</span><span>上次拉取</span><span></span></div>
                    {outputs.map(output => {
                        const outputId = Number(output.id);
                        const derived = statuses.get(outputId);
                        const alerts = derived?.alerts ?? [];
                        const stopped = Boolean(derived && !['ok', 'prev_cache'].includes(derived.status));
                        const statusClass = stopped ? 'err' : derived?.status === 'prev_cache' ? 'warn' : alerts.length > 0 ? 'warn' : 'ok';
                        const statusLabel = stopped ? '已停止下发' : derived?.status === 'prev_cache' ? '待更新' : alerts.length > 0 ? '告警' : '正常';
                        const selection = parseOutputSelection(output.selection_json);
                        const selectedIds = selectionSourceIds(selection);
                        const sourceText = selectedIds.length > 0
                            ? selectedIds.map(sourceId => sourceNames.get(sourceId) ?? `#${sourceId}`).join('、')
                            : '未选择来源';
                        const pins = Array.isArray(selection.pins) ? selection.pins.length : 0;
                        const modeText = selection.mode === 'pins'
                            ? `手动选择 ${pins} 个`
                            : selection.mode === 'filter'
                                ? [selection.keyword ? `名称包含“${selection.keyword}”` : '', selection.excludeKeyword ? `不包含“${selection.excludeKeyword}”` : ''].filter(Boolean).join('，') || '按名称筛选'
                                : '全部节点';
                        const usageText = String(output.userinfo_mode) === 'pinned'
                            ? (sourceNames.get(Number(output.userinfo_source_id)) ?? '固定源')
                            : String(output.userinfo_mode) === 'auto' ? '自动第一个' : '不显示';
                        const quotaText = output.quota_mode === 'pulls'
                            ? `${output.quota_period === 'total' ? '累计' : '本月'} ${String(output.quota_limit ?? '—')} 次`
                            : output.quota_mode === 'upstream'
                                ? `跟随机场用量${output.quota_limit_bytes ? `（${(Number(output.quota_limit_bytes) / 1073741824).toFixed(2)} GiB）` : ''}`
                                : '不限制';
                        return (
                        <article class={`out-item${stopped ? ' stopped' : ''}`} id={`output-${outputId}`}>
                            <div class="out-row">
                                <div class="out-name">
                                    <h2>{String(output.name)}</h2>
                                    <span class="sub">{String(output.format)} · {String(output.template_name ?? '不使用模板')}</span>
                                </div>
                                <span class={`out-status ${statusClass}`}>{statusLabel}<div class="sub">{derived?.detail ?? `缓存 ${String(output.cache_state ?? '')}`}</div></span>
                                <span class="out-count">{derived?.nodeCount ?? 0}</span>
                                <div class="out-quota"><span>{quotaText}</span></div>
                                <span class="out-last">{fmtTime(output.last_pull_at)}</span>
                                <div class="out-row-actions">
                                    <a class="link-btn" href={`/admin/outputs/${outputId}/edit`}>编辑</a>
                                    <button class="link-btn out-toggle" type="button" aria-expanded="false">展开更多</button>
                                </div>
                            </div>
                            <div class="out-detail">
                                {(alerts.length > 0 || stopped) && (
                                    <div class="out-warning">
                                        <div>{stopped ? <strong class="err">已停止下发：</strong> : <strong class="warn">告警：</strong>}{alerts.length > 0 ? alerts.join('；') : derived?.detail}</div>
                                        <a class="btn small ghost" href={`/admin/outputs/${outputId}/edit`}>调整设置</a>
                                    </div>
                                )}
                                <dl>
                                    <div><dt>来源</dt><dd>{sourceText}</dd></div>
                                    <div><dt>选节点</dt><dd>{modeText}</dd></div>
                                    <div><dt>客户端显示的用量</dt><dd>{usageText}</dd></div>
                                    <div><dt>订阅链接</dt><dd>尾号 …{String(output.token_hint ?? '')} · 版本 v{Number(output.version)}</dd></div>
                                </dl>
                                <div class="out-detail-actions">
                                    <button class="btn small ghost out-act" data-act="preview" data-id={String(outputId)} type="button">预览配置</button>
                                    <button class="btn small ghost out-act" data-act="test-pull" data-id={String(outputId)} type="button">测试拉取</button>
                                    <button class="btn small ghost out-act" data-act="regenerate-token" data-id={String(outputId)} data-version={String(output.version)} type="button">重新生成链接</button>
                                    <span class="spacer"></span>
                                    <button class="link-btn out-act" data-act="toggle" data-id={String(outputId)} data-enabled={String(output.enabled)} type="button">{Number(output.enabled) === 1 ? '停用' : '启用'}</button>
                                    <button class="link-btn danger out-act" data-act="delete" data-id={String(outputId)} type="button">删除</button>
                                </div>
                                <div class="out-result" data-id={String(outputId)}></div>
                            </div>
                        </article>
                        );
                    })}
                    {outputs.length === 0 && <p class="sub" style="padding:20px 24px">还没有出口。 <a href="/admin/outputs/new">新建出口 →</a></p>}
                </div>
            </div>
            <p class="sub" style="margin-top:12px">订阅链接只在创建或重新生成时显示一次。丢失后请重新生成，旧链接会立即失效（7 天内访问旧链返回 410）。</p>
            <div class="card" id="previewBox" style="display:none"><h3 style="margin-top:0">配置预览</h3><div id="previewMeta" class="sub" style="margin-bottom:8px"></div><div id="previewHeaders" class="mono" style="font-size:13px;background:var(--head);border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin-bottom:10px"></div><pre class="code" id="previewText"></pre></div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
document.querySelectorAll('.out-toggle').forEach(b=>b.onclick=()=>{const item=b.closest('.out-item');if(!item)return;const open=item.classList.toggle('open');b.setAttribute('aria-expanded',String(open));b.textContent=open?'收起':'展开更多'});
document.querySelectorAll('.out-act').forEach(b=>b.onclick=async()=>{const id=b.dataset.id;const box=document.querySelector('.out-result[data-id="'+id+'"]');const show=html=>{box.innerHTML=html};
try{
if(b.dataset.act==='preview'){const j=await api('/admin/api/outputs/'+id+'/preview',{method:'POST',body:'{}'});document.getElementById('previewBox').style.display='block';const d=j.diagnosis||{};document.getElementById('previewMeta').innerHTML='格式 '+esc(j.format)+' · '+Number(j.bytes||0)+' 字节 · '+Number(j.nodeCount||0)+' 节点 · '+Number(j.sourceCount||0)+' 个来源 · <span class="'+(Number(d.httpStatus)===200?'ok':'warn')+'">HTTP '+esc(String(d.httpStatus??''))+' '+esc(d.reason||'')+'</span> · 预计缓存路径 '+esc(j.cachePath||'none')+' · '+(j.textOrigin==='cache'?'正文为实际缓存':'正文为当前配置预览')+(d.detail?' · '+esc(d.detail):'')+(d.alerts&&d.alerts.length?'<br><span class="warn">'+esc(d.alerts.join('；'))+'</span>':'');document.getElementById('previewHeaders').innerHTML=Object.entries(j.headers||{}).map(([k,v])=>esc(k+': '+v)).join('<br>');document.getElementById('previewText').textContent=j.text;window.scrollTo(0,document.body.scrollHeight)}
else if(b.dataset.act==='test-pull'){const j=await api('/admin/api/outputs/'+id+'/test-pull',{method:'POST',body:'{}'});show('<p>诊断：HTTP '+j.status+' · '+(j.reason||'')+' · '+esc(j.publicMsg||'')+' <span class=sub>'+esc(j.internalReason||'')+'</span>'+(j.alerts?.length?'<br><span class=warn>'+esc(j.alerts.join('；'))+'</span>':'')+'</p>')}
else if(b.dataset.act==='regenerate-token'){if(!confirm('重新生成后旧链接立即失效（7 天内返回 410），继续？'))return;const j=await api('/admin/api/outputs/'+id+'/regenerate-token',{method:'POST',body:JSON.stringify({version:Number(b.dataset.version)})});b.dataset.version=String(j.version||Number(b.dataset.version)+1);const abs=new URL(j.url,location.origin).href;show('<p class=warn>新链接只显示一次，请立即复制保存，关闭后将无法再次查看：</p><p class=mono><a href="'+esc(abs)+'">'+esc(abs)+'</a></p><button class="btn small regen-copy" type="button" data-url="'+esc(abs)+'">复制链接</button>');box.querySelector('.regen-copy')?.addEventListener('click',async ev=>{try{await navigator.clipboard.writeText(abs);ev.currentTarget.textContent='已复制'}catch{}})}
else if(b.dataset.act==='toggle'){const cur=await api('/admin/api/outputs/'+id);await api('/admin/api/outputs/'+id,{method:'PUT',body:JSON.stringify({version:Number(cur.output.version),enabled:b.dataset.enabled!=='1'})});location.reload()}
else if(b.dataset.act==='delete'){if(!confirm('确定删除这个出口？'))return;await api('/admin/api/outputs/'+id,{method:'DELETE'});location.reload()}
}catch(e){show('<p class=err>'+esc(e.message)+'</p>')}});
`}} />
        </Shell>
    );
}

function renderNewOutputPage(sources: Row[], templates: Row[]) {
    return (
        <Shell title="新建出口" active="outputs">
            <p><a href="/admin/outputs">← 返回订阅出口</a></p>
            <h1>新建出口</h1>
            <div class="stepdots"><span class="on" data-dot="1">1 选源与节点</span><span data-dot="2">2 格式与模板</span><span data-dot="3">3 用量与配额</span></div>
            <div class="card step on" data-step="1">
                <h3 style="margin-top:0">从哪些源取节点</h3>
                {sources.map(source => <label style="color:var(--ink)"><input type="checkbox" class="src-check" value={String(source.id)} checked={Number(source.enabled) === 1} style="width:auto" /> {String(source.name)} <span class="sub">{Number(source.node_count ?? 0)} 个节点</span></label>)}
                {sources.length === 0 && <p class="err">还没有订阅源，请先 <a href="/admin/sources">添加订阅源</a>。</p>}
                <h3>选节点</h3>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="all" checked style="width:auto" /> 全部节点</label>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="filter" style="width:auto" /> 按名称筛选</label>
                <div class="row">
                    <div><label>名称包含</label><input id="kwInclude" placeholder="例如 日本" /></div>
                    <div><label>名称不包含</label><input id="kwExclude" placeholder="例如 过期" /></div>
                </div>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="pins" style="width:auto" /> 手动选择</label>
                <div id="nodePool" class="sub">勾选上方源后，这里会列出节点供手动选择。</div>
                <p><button class="btn yellow" id="toStep2" type="button">下一步：格式与模板</button></p>
            </div>
            <div class="card step" data-step="2">
                <label>出口名称</label><input id="outName" placeholder="例如 MacBook 主力" />
                <label>客户端格式</label>
                <select id="outFormat"><option value="clash">Clash antimatter · ClashVerge/Mihomo</option><option value="singbox">Sing-box</option><option value="surge">Surge</option><option value="v2ray">V2Ray（仅节点列表，不需要模板）</option></select>
                <label>策略模板</label>
                <select id="outTemplate">{templates.map(t => <option value={String(t.id)} selected={Number(t.is_default) === 1}>{String(t.name)}{Number(t.is_default) === 1 ? '（默认）' : ''}</option>)}</select>
                <p><button class="btn ghost" data-back="1" type="button">上一步</button> <button class="btn yellow" id="toStep3" type="button">下一步：用量与配额</button></p>
            </div>
            <div class="card step" data-step="3">
                <label>限额方式</label>
                <select id="quotaMode"><option value="none">不限制</option><option value="pulls">限制拉取次数</option><option value="upstream">跟随机场用量</option></select>
                <div class="row">
                    <div><label>次数上限</label><input id="quotaLimit" type="number" value="100" /></div>
                    <div><label>周期</label><select id="quotaPeriod"><option value="monthly">每月</option><option value="total">总量</option></select></div>
                    <div><label>用量上限（GiB，跟随机场用量时）</label><input id="quotaGiB" type="number" value="50" /></div>
                </div>
                <label>客户端显示谁的用量</label>
                <select id="userinfoMode"><option value="none">不显示</option><option value="pinned">固定源</option><option value="auto">自动第一个</option></select>
                <label>绑定用量源（固定源模式必填）</label>
                <select id="userinfoSource"><option value="">不绑定</option>{sources.filter(s => s.kind === 'airport').map(s => <option value={String(s.id)}>{String(s.name)}</option>)}</select>
                <p id="outMsg"></p>
                <p><button class="btn ghost" data-back="2" type="button">上一步</button> <button class="btn yellow" id="createOutBtn" type="button">创建出口</button></p>
            </div>
            <div class="card step" data-step="4">
                <h3 style="margin-top:0">出口已创建</h3>
                <p class="warn">现在复制链接，离开后不再显示。</p>
                <p class="mono" id="newUrl" style="background:#F6F7F8;border:1px solid #D5DADD;border-radius:8px;padding:12px;user-select:all"></p>
                <p><button class="btn" id="copyUrlBtn" type="button">复制链接</button> <a class="btn ghost" id="savedLinkBtn" href="/admin/outputs">我已保存，返回列表</a></p>
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
function gotoStep(n){document.querySelectorAll('.step').forEach(s=>s.classList.toggle('on',s.dataset.step===String(n)));document.querySelectorAll('[data-dot]').forEach(d=>d.classList.toggle('on',Number(d.dataset.dot)<=n))}
document.querySelectorAll('[data-back]').forEach(b=>b.onclick=()=>gotoStep(Number(b.dataset.back)));
const airportEnabledIds=new Set(${JSON.stringify(sources.filter(s => s.kind === 'airport' && Number(s.enabled) === 1).map(s => Number(s.id)))});
let nodeLoadSeq=0;
async function loadNodes(){const seq=++nodeLoadSeq;const prevChecked=new Set([...document.querySelectorAll('.pin-check:checked')].map(x=>x.value));const ids=[...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value));const j=await api('/admin/api/nodes');if(seq!==nodeLoadSeq)return;const pool=j.nodes.filter(n=>ids.includes(n.sourceId));const box=document.getElementById('nodePool');if(!pool.length){box.innerHTML='<span class=sub>暂无可选节点</span>';return}box.innerHTML=pool.map((n,i)=>'<label style="color:var(--ink);display:block"><input type=checkbox class=pin-check value="'+esc(n.nodeKey)+'"'+(prevChecked.has(n.nodeKey)?' checked':'')+' style="width:auto" /> <span class=badge>'+esc(n.country)+'</span> '+esc(n.name)+' <span class=sub>'+esc(n.proto)+' · '+esc(n.sourceName)+'</span></label>').join('')}
function syncUserinfo(resetMode){const selected=new Set([...document.querySelectorAll('.src-check:checked')].map(x=>x.value));const sel=document.getElementById('userinfoSource');const current=sel.value;let valid=false;[...sel.options].forEach(o=>{if(!o.value)return;const keep=selected.has(o.value)&&airportEnabledIds.has(Number(o.value));o.hidden=!keep;o.disabled=!keep;if(keep&&o.value===current)valid=true});if(current&&!valid){sel.value='';if(resetMode)document.getElementById('userinfoMode').value='none'}}
document.querySelectorAll('.src-check').forEach(x=>x.onchange=()=>{loadNodes();syncUserinfo(true)});
loadNodes();syncUserinfo(false);
function syncNewOutputFields(){const f=document.getElementById('outFormat').value;const tpl=document.getElementById('outTemplate');tpl.disabled=f==='v2ray';tpl.closest('div')?.querySelector('label')&&(tpl.previousElementSibling&&(tpl.previousElementSibling.style.opacity=f==='v2ray'?'0.5':'1'));
const q=document.getElementById('quotaMode').value;const showPulls=q==='pulls',showUp=q==='upstream';document.getElementById('quotaLimit').closest('div').style.display=showPulls?'':'none';document.getElementById('quotaPeriod').closest('div').style.display=showPulls?'':'none';document.getElementById('quotaGiB').closest('div').style.display=showUp?'':'none'}
document.getElementById('outFormat').onchange=syncNewOutputFields;document.getElementById('quotaMode').onchange=syncNewOutputFields;syncNewOutputFields();
let linkSaved=false;document.getElementById('savedLinkBtn').onclick=()=>{linkSaved=true};
window.addEventListener('beforeunload',e=>{if(!linkSaved&&document.querySelector('.step[data-step="4"]')?.classList.contains('on')){e.preventDefault()}});
document.getElementById('toStep2').onclick=()=>{if(!document.querySelector('.src-check:checked')){alert('至少选择一个订阅源');return}gotoStep(2)};
document.getElementById('toStep3').onclick=()=>{if(!document.getElementById('outName').value.trim()){alert('请填写出口名称');return}gotoStep(3)};
document.getElementById('createOutBtn').onclick=async()=>{const m=document.getElementById('outMsg');try{
const format=document.getElementById('outFormat').value;const mode=document.querySelector('input[name=selMode]:checked').value;
const selection={sources:[...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value)),mode};
if(mode==='pins')selection.pins=[...document.querySelectorAll('.pin-check:checked')].map(x=>x.value);
if(mode==='filter'){selection.keyword=document.getElementById('kwInclude').value.trim();selection.excludeKeyword=document.getElementById('kwExclude').value.trim()}
const quotaMode=document.getElementById('quotaMode').value;const gib=Number(document.getElementById('quotaGiB').value||0);
const body={name:document.getElementById('outName').value.trim(),format,selection,policyTemplateId:document.getElementById('outTemplate').value?Number(document.getElementById('outTemplate').value):null,quotaMode,quotaPeriod:document.getElementById('quotaPeriod').value,quotaLimit:quotaMode==='pulls'?Number(document.getElementById('quotaLimit').value||0):null,quotaLimitBytes:quotaMode==='upstream'?Math.floor(gib*1073741824):null,userinfoMode:document.getElementById('userinfoMode').value,userinfoSourceId:document.getElementById('userinfoSource').value?Number(document.getElementById('userinfoSource').value):null};
const j=await api('/admin/api/outputs',{method:'POST',body:JSON.stringify(body)});
document.getElementById('newUrl').textContent=new URL(j.url,location.origin).href;gotoStep(4);
}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
document.getElementById('copyUrlBtn').onclick=async()=>{try{await navigator.clipboard.writeText(document.getElementById('newUrl').textContent);document.getElementById('copyUrlBtn').textContent='已复制'}catch{document.getElementById('copyUrlBtn').textContent='请手动复制'}};
`}} />
        </Shell>
    );
}

function renderOutputEditPage(output: Row, sources: Row[], templates: Row[], allNodes: Array<{ sourceId: number; sourceName: string; name: string; rawName: string; country: string; nodeKey: string; proto: string; matchIndex?: string }>, rebindNodes: Array<NormalizedNode & { rawName?: string; sourceId?: number }> = []) {
    const selection = parseOutputSelection(output.selection_json);
    const selectedSources = new Set((selection.sources ?? []).map(Number));
    const pins = new Set(selection.pins ?? []);
    const mode = selection.mode ?? 'all';
    const selectedEnabledNodes = rebindNodes.filter(node => node.sourceId !== undefined && selectedSources.has(node.sourceId));
    const stalePinList = stalePinDetails(selection, selectedEnabledNodes);
    const nodeSourceIds = new Map(allNodes.map(node => [node.nodeKey, node.sourceId]));
    const editNodesJson = JSON.stringify(allNodes).replace(/</g, '\\u003c');
    const pinMetaJson = JSON.stringify(selection.pinMeta ?? {}).replace(/</g, '\\u003c');
    const pinsJson = JSON.stringify([...pins]).replace(/</g, '\\u003c');
    const initialGiB = output.quota_limit_bytes ? String(Number(output.quota_limit_bytes) / 1073741824) : '';
    const gib = output.quota_limit_bytes ? initialGiB : '50';
    return (
        <Shell title="编辑出口" active="outputs">
            <p><a href="/admin/outputs">← 返回订阅出口</a></p>
            <h1>编辑出口</h1>
            <p class="lead">格式 {String(output.format)} 创建后不可修改；其余项保存后会在下次拉取时更新。Token 不在此页更换，需要时到出口列表点“重新生成链接”。</p>
            <div class="card">
                <input type="hidden" id="outId" value={String(output.id)} />
                <input type="hidden" id="outVersion" value={String(output.version)} />
                <div class="seg-tabs">
                    <button class="seg-tab on" data-edit-tab="basic" type="button">基本配置</button>
                    <button class="seg-tab" data-edit-tab="sources" type="button">来源与节点</button>
                    <button class="seg-tab" data-edit-tab="quota" type="button">用量与配额</button>
                </div>
                <div class="seg-panel on" data-edit-panel="basic">
                    <label>出口名称</label><input id="outName" value={String(output.name)} />
                    <label>启用状态</label>
                    <select id="outEnabled"><option value="1" selected={Number(output.enabled) === 1}>启用</option><option value="0" selected={Number(output.enabled) !== 1}>停用</option></select>
                    <label>策略模板</label>
                    <select id="outTemplate">{templates.map(t => <option value={String(t.id)} selected={Number(output.policy_template_id) === Number(t.id)}>{String(t.name)}</option>)}</select>
                </div>
                <div class="seg-panel" data-edit-panel="sources">
                    <h3 style="margin-top:0">订阅源</h3>
                    {sources.map(source => <label style="color:var(--ink)"><input type="checkbox" class="src-check" value={String(source.id)} checked={selectedSources.has(Number(source.id))} style="width:auto" /> {String(source.name)} <span class="sub">{Number(source.node_count ?? 0)} 个节点</span></label>)}
                    <h3>选节点</h3>
                    <label style="color:var(--ink)"><input type="radio" name="selMode" value="all" checked={mode === 'all'} style="width:auto" /> 全部节点</label>
                    <label style="color:var(--ink)"><input type="radio" name="selMode" value="filter" checked={mode === 'filter'} style="width:auto" /> 按名称筛选</label>
                    <div class="row">
                        <div><label>名称包含</label><input id="kwInclude" value={String(selection.keyword ?? '')} /></div>
                        <div><label>名称不包含</label><input id="kwExclude" value={String(selection.excludeKeyword ?? '')} /></div>
                    </div>
                    <label style="color:var(--ink)"><input type="radio" name="selMode" value="pins" checked={mode === 'pins'} style="width:auto" /> 手动选择</label>
                    <div id="pinPool">
                        {allNodes.map(node => (
                            <label class="pin-node" style={`color:var(--ink);display:${selectedSources.has(node.sourceId) ? 'block' : 'none'}`} data-source-id={String(node.sourceId)}>
                                <input type="checkbox" class="pin-check" value={node.nodeKey} checked={pins.has(node.nodeKey)} style="width:auto" />{' '}
                                <span class="badge">{node.country}</span> {node.name} <span class="sub">{node.proto} · {node.sourceName}</span>
                            </label>
                        ))}
                        {allNodes.length === 0 && <p class="sub">暂无可选节点。</p>}
                    </div>
                    <div id="stalePinsBox">
                    {stalePinList.length > 0 && (
                        <div>
                            <h3>已失效的手选节点（{stalePinList.length}）</h3>
                            <p class="sub">这些节点当前不在选中的启用来源中。默认保留选择，节点恢复后会自动重新命中；取消勾选才会移除。</p>
                            {stalePinList.map(detail => (
                                <div class="stale-pin-row" style="margin:8px 0">
                                    <label style="color:var(--ink);display:block">
                                        <input type="checkbox" class="pin-check-stale" value={detail.pin} checked style="width:auto" />{' '}
                                        <span class="warn">已失效</span>{' '}
                                        {detail.meta ? <span class="pin-stale-meta">{detail.meta.name} <span class="sub">· {detail.meta.proto} · {detail.meta.country}</span></span> : <span class="mono">{detail.pin.slice(0, 12)}…</span>}
                                    </label>
                                    {detail.suggestions.length > 0 && (
                                        <div class="rebind-list">
                                            <div class="rebind-title">建议重绑（人工确认，保存后生效）：</div>
                                            {detail.suggestions.map(s => {
                                                const targetSourceId = nodeSourceIds.get(s.nodeKey);
                                                return (
                                                    <div class="rebind-item" data-source-id={targetSourceId === undefined ? '' : String(targetSourceId)}>
                                                        <span class="rebind-info">候选：<strong>{s.name}</strong> · {s.proto}{s.reason === 'match_index' ? '（同协议/服务器/端口）' : '（同名同协议）'}</span>
                                                        <button type="button" class="btn small ghost pin-rebind" data-stale={detail.pin} data-target={s.nodeKey}>改用</button>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                    {detail.meta && detail.suggestions.length === 0 && <p class="sub" style="margin:2px 0 0 24px">未找到匹配的现有节点，可手动勾选上方节点。</p>}
                                </div>
                            ))}
                        </div>
                    )}
                    </div>
                </div>
                <div class="seg-panel" data-edit-panel="quota">
                    <h3 style="margin-top:0">用量与配额</h3>
                    <div class="row">
                        <div><label>限额方式</label>
                            <select id="quotaMode">
                                <option value="none" selected={String(output.quota_mode) === 'none'}>不限制</option>
                                <option value="pulls" selected={String(output.quota_mode) === 'pulls'}>限制拉取次数</option>
                                <option value="upstream" selected={String(output.quota_mode) === 'upstream'}>跟随机场用量</option>
                            </select></div>
                        <div><label>周期</label><select id="quotaPeriod"><option value="monthly" selected={String(output.quota_period) === 'monthly'}>每月</option><option value="total" selected={String(output.quota_period) === 'total'}>总量</option></select></div>
                        <div><label>次数上限</label><input id="quotaLimit" type="number" value={output.quota_limit ? String(output.quota_limit) : '100'} /></div>
                        <div><label>用量上限（GiB）</label><input id="quotaGiB" type="number" step="any" value={gib} /></div>
                    </div>
                    <div class="row">
                        <div><label>客户端显示谁的用量</label>
                            <select id="userinfoMode">
                                <option value="none" selected={String(output.userinfo_mode) === 'none'}>不显示</option>
                                <option value="pinned" selected={String(output.userinfo_mode) === 'pinned'}>固定源</option>
                                <option value="auto" selected={String(output.userinfo_mode) === 'auto'}>自动第一个</option>
                            </select></div>
                        <div><label>绑定用量源</label>
                            <select id="userinfoSource"><option value="">不绑定</option>{sources.filter(s => s.kind === 'airport').map(s => <option value={String(s.id)} selected={Number(output.userinfo_source_id) === Number(s.id)}>{String(s.name)}</option>)}</select></div>
                    </div>
                </div>
                <p id="editMsg"></p>
                <p><button class="btn yellow" id="saveOutBtn" type="button">保存修改</button> <a class="btn ghost" href="/admin/outputs">取消</a></p>
            </div>
            <div class="card">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
                    <h3 style="margin:0">配置诊断 <span class="sub" style="font-weight:400;font-size:13px">基于已保存配置</span></h3>
                    <button class="btn small ghost" id="diagBtn" type="button">重新诊断</button>
                </div>
                <div id="diagBox"><p class="sub">诊断中…</p></div>
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const airportEnabledIds=new Set(${JSON.stringify(sources.filter(s => s.kind === 'airport' && Number(s.enabled) === 1).map(s => Number(s.id)))});
const initialQuotaMode=${JSON.stringify(String(output.quota_mode))};const initialQuotaGiB=${JSON.stringify(initialGiB)};
document.querySelectorAll('[data-edit-tab]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-edit-tab]').forEach(x=>x.classList.toggle('on',x===b));document.querySelectorAll('[data-edit-panel]').forEach(p=>p.classList.toggle('on',p.dataset.editPanel===b.dataset.editTab))});
function syncUserinfo(resetMode){const selected=new Set([...document.querySelectorAll('.src-check:checked')].map(x=>x.value));const sel=document.getElementById('userinfoSource');const current=sel.value;let valid=false;[...sel.options].forEach(o=>{if(!o.value)return;const keep=selected.has(o.value)&&airportEnabledIds.has(Number(o.value));o.hidden=!keep;o.disabled=!keep;if(keep&&o.value===current)valid=true});if(current&&!valid){sel.value='';if(resetMode)document.getElementById('userinfoMode').value='none'}}
const editNodes=${editNodesJson};const editPinMeta=${pinMetaJson};const selectedPins=new Set(${pinsJson});
function metaForPin(pin){if(editPinMeta[pin])return editPinMeta[pin];const n=editNodes.find(x=>x.nodeKey===pin);if(!n)return null;return {name:n.rawName||n.name,proto:n.proto,country:n.country,matchIndex:n.matchIndex}}
function selectedSourceIdSet(){return new Set([...document.querySelectorAll('.src-check:checked')].map(x=>x.value))}
function availableEditNodes(){const s=selectedSourceIdSet();return editNodes.filter(n=>s.has(String(n.sourceId)))}
function syncPinPool(){const s=selectedSourceIdSet();document.querySelectorAll('.pin-node').forEach(l=>{const on=s.has(l.dataset.sourceId);l.style.display=on?'block':'none';const cb=l.querySelector('.pin-check');if(cb)cb.checked=selectedPins.has(cb.value)})}
function editSuggestions(pin){const meta=metaForPin(pin);if(!meta)return [];const avail=availableEditNodes();const valid=new Set(avail.filter(n=>selectedPins.has(n.nodeKey)).map(n=>n.nodeKey));const seen=new Set();const out=[];for(const n of avail){if(valid.has(n.nodeKey))continue;const byMatch=Boolean(meta.matchIndex&&n.matchIndex===meta.matchIndex);const byName=Boolean(meta.name&&(!meta.proto||n.proto===meta.proto)&&(n.name===meta.name||n.rawName===meta.name));if(!byMatch&&!byName)continue;if(seen.has(n.nodeKey))continue;seen.add(n.nodeKey);out.push({n,reason:byMatch?'match_index':'name_proto'})}out.sort((a,b)=>a.reason===b.reason?a.n.name.localeCompare(b.n.name):a.reason==='match_index'?-1:1);return out.slice(0,5)}
function renderStalePins(){const box=document.getElementById('stalePinsBox');if(!box)return;const avail=availableEditNodes();const availKeys=new Set(avail.map(n=>n.nodeKey));const stale=[...selectedPins].filter(p=>!availKeys.has(p));if(!stale.length){box.innerHTML='';return}let html='<h3>已失效的手选节点（'+stale.length+'）</h3><p class="sub">这些节点当前不在选中的启用来源中。默认保留选择，节点恢复后会自动重新命中；取消勾选才会移除。</p>';for(const pin of stale){const meta=metaForPin(pin);const sugs=editSuggestions(pin);html+='<div class="stale-pin-row" style="margin:8px 0"><label style="color:var(--ink);display:block"><input type="checkbox" class="pin-check-stale" value="'+esc(pin)+'" checked style="width:auto"> <span class="warn">已失效</span> ';html+=meta?'<span class="pin-stale-meta">'+esc(meta.name)+' <span class="sub">· '+esc(meta.proto||'')+' · '+esc(meta.country||'')+'</span></span>':'<span class="mono">'+esc(pin.slice(0,12))+'…</span>';html+='</label>';if(sugs.length){html+='<div class="rebind-list"><div class="rebind-title">建议重绑（人工确认，保存后生效）：</div>';for(const s of sugs){const n=s.n;html+='<div class="rebind-item" data-source-id="'+esc(String(n.sourceId))+'" data-node-key="'+esc(n.nodeKey)+'"><span class="rebind-info">候选：<strong>'+esc(n.name)+'</strong> · '+esc(n.proto)+(s.reason==='match_index'?'（同协议/服务器/端口）':'（同名同协议）')+'</span><button type="button" class="btn small ghost pin-rebind" data-stale="'+esc(pin)+'" data-target="'+esc(n.nodeKey)+'">改用</button></div>'}html+='</div>'}else if(meta){html+='<p class="sub" style="margin:2px 0 0 24px">未找到匹配的现有节点，可手动勾选上方节点。</p>'}html+='</div>'}box.innerHTML=html}
function refreshEditCandidates(){syncPinPool();renderStalePins()}
const editPinPool=document.getElementById('pinPool');if(editPinPool)editPinPool.addEventListener('change',e=>{const cb=e.target.closest('.pin-check');if(!cb)return;if(cb.checked)selectedPins.add(cb.value);else selectedPins.delete(cb.value);refreshEditCandidates()});
const stalePinsBox=document.getElementById('stalePinsBox');if(stalePinsBox){stalePinsBox.addEventListener('change',e=>{const cb=e.target.closest('.pin-check-stale');if(!cb)return;if(cb.checked)selectedPins.add(cb.value);else selectedPins.delete(cb.value);refreshEditCandidates()});stalePinsBox.addEventListener('click',e=>{const b=e.target.closest('.pin-rebind');if(!b)return;const target=availableEditNodes().find(n=>n.nodeKey===b.dataset.target);if(!target){alert('目标节点当前不可选，请刷新页面');return}selectedPins.delete(b.dataset.stale);selectedPins.add(b.dataset.target);dirty=true;refreshEditCandidates()})}
document.querySelectorAll('.src-check').forEach(x=>x.onchange=()=>{syncUserinfo(true);refreshEditCandidates()});
document.getElementById('userinfoMode').onchange=()=>syncUserinfo(false);
refreshEditCandidates();syncUserinfo(false);
let dirty=false;document.querySelectorAll('input,select,textarea').forEach(el=>el.addEventListener('input',()=>{dirty=true}));document.querySelectorAll('input,select,textarea').forEach(el=>el.addEventListener('change',()=>{dirty=true}));
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=''}});
document.getElementById('saveOutBtn').onclick=async()=>{const m=document.getElementById('editMsg');try{
const mode=document.querySelector('input[name=selMode]:checked').value;
const selection={sources:[...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value)),mode};
if(mode==='pins')selection.pins=[...selectedPins];
if(mode==='filter'){selection.keyword=document.getElementById('kwInclude').value.trim();selection.excludeKeyword=document.getElementById('kwExclude').value.trim()}
const quotaMode=document.getElementById('quotaMode').value;const gib=Number(document.getElementById('quotaGiB').value||0);
const quotaRaw=document.getElementById('quotaGiB').value;
const body={version:Number(document.getElementById('outVersion').value||1),name:document.getElementById('outName').value.trim(),enabled:document.getElementById('outEnabled').value==='1',selection,policyTemplateId:document.getElementById('outTemplate').value?Number(document.getElementById('outTemplate').value):null,quotaMode,quotaPeriod:document.getElementById('quotaPeriod').value,quotaLimit:quotaMode==='pulls'?Number(document.getElementById('quotaLimit').value||0):null,userinfoMode:document.getElementById('userinfoMode').value,userinfoSourceId:document.getElementById('userinfoSource').value?Number(document.getElementById('userinfoSource').value):null};
if(quotaMode==='upstream'){if(quotaMode!==initialQuotaMode||quotaRaw!==initialQuotaGiB)body.quotaLimitBytes=Math.floor(gib*1073741824)}else body.quotaLimitBytes=null;
await api('/admin/api/outputs/'+document.getElementById('outId').value,{method:'PUT',body:JSON.stringify(body)});
dirty=false;
location.href='/admin/outputs';
}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
const diagOutputId=Number(document.getElementById('outId').value);
async function runDiagnosis(){const box=document.getElementById('diagBox');if(!box)return;try{const j=await api('/admin/api/outputs/'+diagOutputId+'/test-pull',{method:'POST',body:'{}'});const cls=j.status===200?'ok':j.status===403?'err':'warn';box.innerHTML='<p style="margin:10px 0 4px"><span class="'+cls+'">HTTP '+j.status+'</span> · <strong>'+esc(j.reason||'ok')+'</strong></p><p class="sub" style="margin:2px 0">'+esc(j.detail||j.publicMsg||'')+'</p>'+(j.internalReason?'<p class="sub" style="margin:2px 0">内部原因：'+esc(j.internalReason)+'</p>':'')+((j.alerts&&j.alerts.length)?'<p class="warn" style="margin:4px 0">'+esc(j.alerts.join('；'))+'</p>':'')}catch(e){box.innerHTML='<p class=err>'+esc(e.message)+'</p>'}}
document.getElementById('diagBtn').onclick=runDiagnosis;runDiagnosis();
`}} />
        </Shell>
    );
}

function renderPullsPage(pulls: Row[], filter: string) {
    const filtered = filter === 'all' ? pulls : pulls.filter(p => String(p.status) === filter);
    const tab = (key: string, label: string) => <a class={filter === key ? 'on' : ''} href={`/admin/pulls?status=${key}`}>{label}</a>;
    return (
        <Shell title="拉取记录" active="pulls">
            <h1>拉取记录</h1>
            <p class="lead">保留 90 天。清理记录不会重置限额。</p>
            <div class="tabs">{tab('all', '全部')}{tab('ok', '成功')}{tab('blocked', '被拦截')}{tab('error', '出错')}</div>
            <table class="t">
                <thead><tr><th>时间</th><th>出口</th><th>结果</th><th>说明</th><th>缓存</th><th>字节</th><th>客户端</th></tr></thead>
                <tbody>
                    {filtered.map(pull => (
                        <tr>
                            <td class="num">{fmtTime(pull.ts)}</td><td class="num">#{String(pull.output_id)}</td>
                            <td><span class={pull.status === 'ok' ? 'ok' : pull.status === 'blocked' ? 'err' : 'warn'}>{pull.status === 'ok' ? '成功' : pull.status === 'blocked' ? '已拦截' : '出错'}</span></td>
                            <td>{String(pull.public_msg ?? '')}<div class="sub">{String(pull.internal_reason ?? '')}</div></td>
                            <td>{String(pull.cache_path ?? '')}</td><td class="num">{Number(pull.bytes ?? 0)}</td><td class="sub">{String(pull.ua ?? '')}</td>
                        </tr>
                    ))}
                    {filtered.length === 0 && <tr><td colspan={7}><strong>没有符合条件的拉取记录</strong><div class="sub">节点为空、生成失败或被限额拦截时，会在这里显示原因。</div></td></tr>}
                </tbody>
            </table>
        </Shell>
    );
}

export async function applyHangarMigrations(db: D1DatabaseLike): Promise<void> {
    await applyMigrations(db);
    await ensureSeedTemplates(db);
}

export { cleanupPulls };

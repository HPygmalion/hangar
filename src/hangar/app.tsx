/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { CryptoBox, hmacHex, randomToken, sha256Hex, timingSafeEqual } from './crypto.js';
import { handleSubPull } from './gateway.js';
import { refreshSource, acceptPendingSource, discardPendingSource, runScheduledRefresh, ConflictError, RefreshError } from './refresh.js';
import { renderFromNodesAndTemplate, previewGroupPlan } from './render.js';
import {
    diagnoseOutput, loadNodesForSelection, parseOutputSelection, positiveSafeInteger, selectionSourceIds,
    type OutputDerivedStatus, type OutputDiagnosis, type OutputSelection, type TemplateSpec,
} from './delivery.js';
import { safeFetchText } from './safeFetch.js';
import { applyOperators } from './operators.js';
import { normalizeProxies } from './intake.js';
import { parseCustomRules } from '../config/customRules.js';
import { HANGAR_LIMITS } from '../config/hangarLimits.js';
import {
    applyMigrations, cleanupPulls, createOutput, createSourceRow, createTemplate, deleteOutput, deleteTemplate,
    ensureSeedTemplates, getOutputById, getSource, getTemplate, listOutputs, listPulls, listSources, listTemplates,
    markOutputsDirtyForTemplate, nowSeconds, reserveLoginAttempt, resetLoginFailures,
    templateReferenceCount, updateSource, updateTemplate, type Row,
    updateOutputCas,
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
        const totalNodes = sources.reduce((sum, s) => sum + Number(s.node_count ?? 0), 0);
        const budget = dailyBudget(sources);
        return c.html(await renderOverview(c, { sources, outputs, pulls, pending, stopped, stale, totalNodes, budget, statuses }));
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
        const sources = await listSources(db);
        const templates = await listTemplates(db);
        const allNodes: Array<{ sourceId: number; sourceName: string; name: string; country: string; nodeKey: string; proto: string }> = [];
        for (const source of sources) {
            const full = await getSource(db, Number(source.id), true);
            const nodes = full?.nodes_json ? JSON.parse(String(full.nodes_json)) as NormalizedNode[] : [];
            for (const node of nodes) allNodes.push({ sourceId: Number(source.id), sourceName: String(source.name), name: node.name, country: node.country, nodeKey: node.nodeKey, proto: String(node.proxy.type ?? '') });
        }
        return c.html(renderOutputEditPage(output, sources, templates, allNodes));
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
        return c.json({
            sources: sources.length,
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
        const refreshMinutes = body.refreshMinutes === undefined ? (kind === 'airport' ? 360 : 0) : Math.max(0, Math.floor(Number(body.refreshMinutes) || 0));
        const id = await createSourceRow(db, { name, kind, refreshMinutes });
        const box = cryptoBox(env);
        const payloadEnc = await box.encrypt(payload, `source:${id}:${kind}`);
        await updateSource(db, id, {
            payload_enc: payloadEnc,
            ops_json: JSON.stringify(body.operators ?? []),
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
        const { payload_enc, nodes_json, pending_nodes_json, ...safe } = source as Row & {
            payload_enc?: string; nodes_json?: string; pending_nodes_json?: string;
        };
        void payload_enc; void nodes_json; void pending_nodes_json;
        const nodes = source.nodes_json ? (JSON.parse(String(source.nodes_json)) as NormalizedNode[]).map(n => ({ name: n.name, country: n.country, nodeKey: n.nodeKey, proto: String(n.proxy.type ?? '') })) : [];
        return c.json({ source: safe, nodes });
    });

    app.put('/admin/api/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ name?: string; enabled?: boolean; refreshMinutes?: number; payload?: string }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const fields: Record<string, unknown> = {};
        if (body.name !== undefined) fields.name = String(body.name).trim();
        if (body.enabled !== undefined) fields.enabled = body.enabled ? 1 : 0;
        if (body.refreshMinutes !== undefined) {
            const minutes = Math.max(0, Math.floor(Number(body.refreshMinutes) || 0));
            fields.refresh_minutes = minutes;
            const existing = await getSource(db, id, true);
            if (minutes !== Number(existing?.refresh_minutes ?? 0)) {
                fields.next_due_at = minutes > 0 ? nowSeconds() + minutes * 60 : null;
            }
        }
        if (body.payload !== undefined && String(body.payload).trim()) {
            const source = await getSource(db, id, true);
            if (source) fields.payload_enc = await cryptoBox(c.env as HangarEnv).encrypt(String(body.payload).trim(), `source:${id}:${String(source.kind)}`);
        }
        await updateSource(db, id, fields);
        return c.json({ source: await getSource(db, id) });
    });

    app.delete('/admin/api/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        await db.prepare('DELETE FROM sources WHERE id = ?').bind(Number(c.req.param('id'))).run();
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
        const body = await readJson<{ operators?: HangarSourceOperator[] }>(c).catch(() => null);
        if (!body || !Array.isArray(body.operators)) return jsonError(c, 400, 'operators array is required');
        const source = await getSource(db, id, true);
        if (!source) return jsonError(c, 404, 'Source not found');
        if (source.status === 'pending_review') return jsonError(c, 409, '该源有待确认快照，请先接受或丢弃再修改处理规则');
        // Validate the chain against current nodes before persisting it.
        try {
            const current = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : [];
            if (current.length) applyOperators(current, body.operators);
        } catch (error) {
            return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid operators');
        }
        const opsVersion = Number(source.ops_version ?? 1) + 1;
        await updateSource(db, id, { ops_json: JSON.stringify(body.operators), ops_version: opsVersion });
        let refreshStatus = 'saved';
        try {
            await refreshSource(db, cryptoBox(env), id, { manual: true, fetchText: deps.fetchText });
            refreshStatus = 'refreshed';
        } catch { refreshStatus = 'saved_refresh_failed'; }
        return c.json({ source: await getSource(db, id), opsVersion, refreshStatus });
    });

    app.post('/admin/api/sources/:id/accept-pending', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const source = await getSource(db, id, true);
        if (!source || source.status !== 'pending_review') return jsonError(c, 409, 'No pending snapshot to accept');
        const body = await readJson<{ expectedOpsVersion?: number }>(c).catch(() => ({} as { expectedOpsVersion?: number }));
        const expected = body.expectedOpsVersion ?? Number(source.ops_version ?? 0);
        const accepted = await acceptPendingSource(db, id, expected, String(source.pending_snapshot_hash ?? ''));
        if (!accepted) return jsonError(c, 409, 'Pending snapshot changed, refresh the page');
        return c.json({ source: await getSource(db, id) });
    });

    app.post('/admin/api/sources/:id/discard-pending', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        await discardPendingSource(db, Number(c.req.param('id')));
        return c.json({ ok: true });
    });

    app.post('/admin/api/refresh-due', async (c) => {
        const env = c.env as HangarEnv;
        const result = await runScheduledRefresh(env.DB!, cryptoBox(env));
        return c.json(result);
    });

    // ---------- templates API ----------
    app.get('/admin/api/templates', async (c) => c.json({ templates: await listTemplates((c.env as HangarEnv).DB!) }));

    app.post('/admin/api/templates', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const body = await readJson<{ name?: string; desc?: string; is_default?: boolean; base_preset?: string; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown }>(c).catch(() => null);
        if (!body?.name) return jsonError(c, 400, 'name is required');
        const customRulesJson = body.custom_rules_json ?? JSON.stringify(body.customRules ?? []);
        try { parseCustomRules(customRulesJson); } catch (error) { return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid customRules'); }
        const template = await createTemplate(db, {
            name: String(body.name), desc: body.desc ?? null, is_default: Boolean(body.is_default),
            base_preset: body.base_preset ?? 'balanced', group_by_country: body.group_by_country !== false,
            auto_select: body.auto_select !== false, custom_rules_json: customRulesJson,
        });
        return c.json({ template }, 201 as never);
    });

    app.put('/admin/api/templates/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const body = await readJson<{ name?: string; desc?: string; is_default?: boolean; base_preset?: string; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown; version?: number }>(c).catch(() => null);
        if (!body?.name || typeof body.version !== 'number') return jsonError(c, 400, 'name and version are required');
        const customRulesJson = body.custom_rules_json ?? JSON.stringify(body.customRules ?? []);
        try { parseCustomRules(customRulesJson); } catch (error) { return jsonError(c, 400, error instanceof Error ? error.message : 'Invalid customRules'); }
        const updated = await updateTemplate(db, id, {
            name: String(body.name), desc: body.desc ?? null, is_default: Boolean(body.is_default),
            base_preset: body.base_preset ?? 'balanced', group_by_country: body.group_by_country !== false,
            auto_select: body.auto_select !== false, custom_rules_json: customRulesJson,
        }, body.version);
        if (!updated) return jsonError(c, 409, 'Template changed elsewhere, reload before saving');
        try { await markOutputsDirtyForTemplate(db, id); } catch { /* cache_key mismatch handles invalidation */ }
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
        const body = await readJson<{ templateId?: number; base_preset?: string; group_by_country?: boolean; auto_select?: boolean; custom_rules_json?: string; customRules?: unknown; sourceIds?: number[] }>(c).catch(() => null);
        if (!body) return jsonError(c, 400, 'Invalid JSON body');
        const hasDraft = body.base_preset !== undefined || body.group_by_country !== undefined || body.auto_select !== undefined
            || body.custom_rules_json !== undefined || body.customRules !== undefined;
        const templateRow: Row | null = body.templateId ? await getTemplate(db, Number(body.templateId)) : null;
        const template = !hasDraft && templateRow ? {
            base_preset: String(templateRow.base_preset ?? 'balanced'),
            group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
            auto_select: Number(templateRow.auto_select ?? 1) === 1,
            custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
        } : {
            base_preset: body.base_preset ?? (templateRow ? String(templateRow.base_preset ?? 'balanced') : 'balanced'),
            group_by_country: body.group_by_country !== undefined ? body.group_by_country : (templateRow ? Number(templateRow.group_by_country ?? 1) === 1 : true),
            auto_select: body.auto_select !== undefined ? body.auto_select : (templateRow ? Number(templateRow.auto_select ?? 1) === 1 : true),
            custom_rules_json: body.custom_rules_json ?? (body.customRules !== undefined ? JSON.stringify(body.customRules) : (templateRow ? String(templateRow.custom_rules_json ?? '[]') : '[]')),
        };
        const sourceIds = body.sourceIds ?? (await listSources(db)).filter(s => Number(s.enabled) === 1).map(s => Number(s.id));
        const nodes = await loadNodesForSelection(db, { sources: sourceIds, mode: 'all' });
        return c.json({ groups: previewGroupPlan(nodes, template), nodeCount: nodes.length });
    });

    // ---------- outputs API ----------
    app.get('/admin/api/outputs', async (c) => c.json({ outputs: await listOutputs((c.env as HangarEnv).DB!) }));

    app.get('/admin/api/nodes', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const out: Array<Record<string, unknown>> = [];
        for (const source of sources) {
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
        const output = await createOutput(db, tokenHash, token.slice(-4), {
            name, format, selection: selection as Record<string, unknown>, policyTemplateId: format === 'v2ray' ? null : policyTemplateId,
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
        const { token_hash, prev_token_hash, rendered_cache, ...safe } = output as Row & { token_hash?: string; prev_token_hash?: string; rendered_cache?: string };
        void token_hash; void prev_token_hash; void rendered_cache;
        let stalePins: Array<Record<string, unknown>> = [];
        try {
            const selection = JSON.parse(String(output.selection_json ?? '{}')) as { sources?: number[]; mode?: string; pins?: string[] };
            if (selection.mode === 'pins' && Array.isArray(selection.pins)) {
                const nodes = await loadNodesForSelection(db, { sources: selection.sources ?? [], mode: 'all' });
                const currentKeys = new Set(nodes.map(n => n.nodeKey));
                stalePins = selection.pins.filter(pin => !currentKeys.has(pin)).map(pin => ({ pin, suggestions: [] }));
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
        if (String(existing.format) !== 'v2ray') {
            const nextTemplateId = body.policyTemplateId !== undefined
                ? (body.policyTemplateId ? Number(body.policyTemplateId) : null)
                : (existing.policy_template_id ? Number(existing.policy_template_id) : null);
            if (!nextTemplateId || !(await getTemplate(db, nextTemplateId))) {
                return jsonError(c, 400, 'policyTemplateId is required for this format');
            }
        }
        if (selectionChanged) {
            const selectedNodes = await loadNodesForSelection(db, nextSelection);
            if (selectedNodes.length > HANGAR_LIMITS.maxOutputNodes) {
                return jsonError(c, 400, `Output selection exceeds the ${HANGAR_LIMITS.maxOutputNodes}-node limit`, { count: selectedNodes.length });
            }
            if (selectedNodes.length === 0) {
                const existingPins = existingSelection.mode === 'pins' && Array.isArray(existingSelection.pins) ? existingSelection.pins : [];
                const nextPins = Array.isArray(nextSelection.pins) ? nextSelection.pins : [];
                const normalizeIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b).join(',');
                const sameSources = normalizeIds(selectionSourceIds(existingSelection)) === normalizeIds(nextSourceIds);
                const retainedStalePins = existingSelection.mode === 'pins' && nextSelection.mode === 'pins'
                    && sameSources && nextPins.length > 0
                    && nextPins.every(pin => existingPins.includes(pin));
                if (!retainedStalePins) return jsonError(c, 400, 'Selection matches zero nodes');
            }
        }
        const fields: Record<string, unknown> = { version: Number(existing.version) + 1, cache_state: 'dirty' };
        if (body.name !== undefined) fields.name = String(body.name).trim();
        if (body.enabled !== undefined) fields.enabled = body.enabled ? 1 : 0;
        if (body.selection !== undefined) fields.selection_json = JSON.stringify(body.selection);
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
        const updated = await updateOutputCas(db, id, fields, Number(existing.version));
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
            template = { base_preset: 'minimal', group_by_country: false, auto_select: false, custom_rules_json: '[]' };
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
                group_by_country: Number(templateRow.group_by_country ?? 1) === 1,
                auto_select: Number(templateRow.auto_select ?? 1) === 1,
                custom_rules_json: String(templateRow.custom_rules_json ?? '[]'),
            };
        }
        const text = await renderFromNodesAndTemplate(nodes, template, format);
        const bytes = new TextEncoder().encode(text).byteLength;
        if (bytes > HANGAR_LIMITS.maxRenderedCacheBytes) return jsonError(c, 413, 'Rendered output exceeds the size limit', { bytes });
        return c.json({ format, bytes, nodeCount: nodes.length, text, groups: format === 'v2ray' ? [] : previewGroupPlan(nodes, template) });
    });

    app.post('/admin/api/outputs/:id/test-pull', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return jsonError(c, 404, 'Output not found');
        const derived = await deriveOutputStatus(db, output);
        if (derived.status === 'disabled') return c.json({ status: 403, reason: 'disabled', publicMsg: 'Subscription disabled', internalReason: 'disabled' });
        if (derived.httpStatus !== 200) {
            return c.json({
                status: derived.httpStatus,
                reason: derived.reason,
                publicMsg: derived.publicMsg,
                internalReason: derived.internalReason,
                detail: derived.detail,
                alerts: derived.alerts,
            });
        }
        return c.json({
            status: 200, reason: 'ok', nodeCount: derived.nodeCount,
            cacheState: String(output.cache_state ?? ''), detail: derived.detail, alerts: derived.alerts,
        });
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
}) {
    const { sources, outputs, pulls, pending, stopped, stale, totalNodes, budget, statuses } = data;
    const firstRun = sources.length === 0;
    const alerted = outputs.filter(output => (statuses.get(Number(output.id))?.alerts.length ?? 0) > 0);
    const stoppedIds = new Set(stopped.map(output => Number(output.id)));
    const sourceIndex = new Map(sources.map((source, index) => [Number(source.id), index]));
    const outputSources = new Map<number, number[]>();
    for (const output of outputs) {
        const sourceIds = selectionSourceIds(parseOutputSelection(output.selection_json))
            .filter(sourceId => sourceIndex.has(sourceId));
        outputSources.set(Number(output.id), [...new Set(sourceIds)]);
    }
    const sourceCenter = (index: number) => index * 88 + 36;
    const outputCenter = (index: number) => index * 120 + 48;
    const flowHeight = Math.max(sources.length * 88 - 16, outputs.length * 120 - 24, 220);
    const pathMarkup: string[] = [];
    const stopMarkup: string[] = [];
    outputs.forEach((output, outputIndex) => {
        const outputId = Number(output.id);
        const isStopped = stoppedIds.has(outputId);
        const y2 = outputCenter(outputIndex);
        for (const sourceId of outputSources.get(outputId) ?? []) {
            const sourcePos = sourceIndex.get(sourceId) ?? 0;
            const source = sources[sourcePos];
            const y1 = sourceCenter(sourcePos);
            const width = Math.max(3, Math.min(12, 3 + Math.log2(1 + Number(source?.node_count ?? 0))));
            const dash = isStopped ? ' stroke-dasharray="7 7"' : '';
            pathMarkup.push(`<path class="flow-path" data-flow-source="${sourceId}" data-flow-output="${outputId}" d="M0 ${y1} C200 ${y1} 200 ${y2} 400 ${y2}" fill="none" stroke="#F8C800" stroke-width="${width.toFixed(1)}"${dash} vector-effect="non-scaling-stroke"></path>`);
        }
        if (isStopped) {
            const related = (outputSources.get(outputId) ?? []).join(',');
            stopMarkup.push(`<g class="flow-stop-mark" data-flow-sources="${related}"><line x1="384" y1="${y2 - 24}" x2="384" y2="${y2 + 24}" stroke="#F8C800" stroke-width="6" stroke-dasharray="10 6"></line><line x1="392" y1="${y2 - 24}" x2="392" y2="${y2 + 24}" stroke="#F8C800" stroke-width="2"></line></g>`);
        }
    });
    const svgMarkup = `<svg role="img" aria-label="订阅源到订阅出口的节点流向" viewBox="0 0 400 ${flowHeight}" preserveAspectRatio="none">${pathMarkup.join('')}${stopMarkup.join('')}</svg>`;
    const sourceHint = (source: Row) => {
        const sourceId = Number(source.id);
        const affected = outputs.filter(output => (outputSources.get(Number(output.id)) ?? []).includes(sourceId));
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
                                            <a class={`flow-out${isStopped ? ' stopped' : ''}`} href="/admin/outputs" data-flow-output={String(outputId)} data-flow-sources={(outputSources.get(outputId) ?? []).join(',')}>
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
                            const relatedSources = (outputSources.get(outputId) ?? []).map(sourceId => sources[sourceIndex.get(sourceId) ?? 0]).filter(Boolean);
                            return (
                                <a class={`flow-mobile-out${isStopped ? ' stopped' : ''}`} href="/admin/outputs">
                                    <span class="top">
                                        <span><span class="name">{String(output.name)}</span><br /><span class="meta">{String(output.format)} · {String(output.template_name ?? '不使用模板')} · {derived?.detail ?? ''}</span></span>
                                        <span class="count">{derived?.nodeCount ?? 0}</span>
                                    </span>
                                    {relatedSources.length > 0 && (
                                        <span class="flow-chips">
                                            {relatedSources.map(source => <span class="flow-chip">{String(source.name)} {Number(source.node_count ?? 0)}</span>)}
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
            <table class="t">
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
                                <button class="btn small ghost preset-op" data-op="sort" type="button" disabled={isPending}>按名称排序</button>
                                <button class="btn small ghost preset-op" data-op="dedupe" type="button" disabled={isPending}>去重</button>
                            </div>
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
async function saveConn(){const m=document.getElementById('connMsg');try{await api('/admin/api/sources/'+id,{method:'PUT',body:JSON.stringify({name:document.getElementById('editName').value,refreshMinutes:Number(document.getElementById('editRefresh').value||0),enabled:document.getElementById('editEnabled').value==='1'})});m.innerHTML='<span class=ok>已保存</span>'}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}}
document.getElementById('saveConnBtn').onclick=saveConn;
document.getElementById('refreshBtn').onclick=async()=>{try{const j=await api('/admin/api/sources/'+id+'/refresh',{method:'POST',body:'{}'});location.reload()}catch(e){alert(e.message)}};
const presets={exclude:{op:'filter_exclude',pattern:'官网|剩余流量|过期'},include:{op:'filter_include',value:''},replace:{op:'regex_replace',pattern:'\\\\s*·\\\\s*IEPL|\\\\s*\\\\d+\\\\.\\\\d+x',replacement:''},badge:{op:'region_badge'},sort:{op:'sort',field:'name',order:'asc'},dedupe:{op:'dedupe'}};
document.querySelectorAll('.preset-op').forEach(b=>b.onclick=()=>{const ta=document.getElementById('opsJson');if(ta.disabled)return;let arr=[];try{arr=JSON.parse(ta.value||'[]')}catch{arr=[]}arr.push(presets[b.dataset.op]);ta.value=JSON.stringify(arr,null,2);renderRulesPreview()});
document.getElementById('saveOpsBtn').onclick=async()=>{const m=document.getElementById('opsMsg');try{const ops=JSON.parse(document.getElementById('opsJson').value||'[]');const j=await api('/admin/api/sources/'+id+'/operators',{method:'PUT',body:JSON.stringify({operators:ops})});m.innerHTML='<span class=ok>规则已保存（版本 '+j.opsVersion+'），重算：'+esc(j.refreshStatus)+'</span>';setTimeout(()=>location.reload(),700)}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
const jumpSave=document.getElementById('jumpSaveOps');if(jumpSave)jumpSave.onclick=()=>document.getElementById('saveOpsBtn').click();
const acceptBtn=document.getElementById('acceptBtn');if(acceptBtn)acceptBtn.onclick=async()=>{try{await api('/admin/api/sources/'+id+'/accept-pending',{method:'POST',body:'{}'});location.reload()}catch(e){alert(e.message)}};
const discardBtn=document.getElementById('discardBtn');if(discardBtn)discardBtn.onclick=async()=>{try{await api('/admin/api/sources/'+id+'/discard-pending',{method:'POST',body:'{}'});location.reload()}catch(e){alert(e.message)}};
let sourceNodes=[];let sourceOutputs=[];
function safePreviewRegex(pattern,flags){try{return new RegExp(pattern,flags)}catch{return null}}
function previewOperators(list,ops){let rows=list.map(n=>({raw:n.name,name:n.name,country:n.country||'',proto:n.proto||'',nodeKey:n.nodeKey,keep:true}));let error='';
for(const op of ops){if(!op||typeof op!=='object')continue;
if(op.op==='filter_exclude'||op.op==='filter_include'){const re=op.pattern?safePreviewRegex(op.pattern,''):null;if(op.pattern&&!re){error='正则写法有误';break}const needle=String(op.value??op.pattern??'').toLowerCase();rows.forEach(n=>{if(!n.keep)return;const hit=re?re.test(n.name):n.name.toLowerCase().includes(needle);if(op.op==='filter_include'? !hit:hit)n.keep=false})}
else if(op.op==='regex_replace'){const re=safePreviewRegex(op.pattern??'','g');if(!re){error='正则写法有误';break}rows.forEach(n=>{if(n.keep)n.name=n.name.replace(re,String(op.replacement??'')).trim()})}
else if(op.op==='rename_template'){const tpl=String(op.template??'{name}');rows.forEach(n=>{if(n.keep)n.name=tpl.replace(/\\{name\\}/g,n.name).replace(/\\{country\\}/g,n.country).replace(/\\{proto\\}/g,n.proto)})}
else if(op.op==='region_badge'){const badge=String(op.value??op.template??'');rows.forEach(n=>{if(n.keep)n.name=((badge?badge+' ':'')+n.country+' '+n.name).trim()})}
else if(op.op==='remove_flag'){rows.forEach(n=>{if(n.keep)n.name=n.name.replace(/[\\u{1F1E6}-\\u{1F1FF}]{2}/gu,'').trim()})}
else if(op.op==='sort'){const dir=op.order==='desc'?-1:1;const field=op.field==='country'?'country':'name';const kept=rows.filter(n=>n.keep).sort((a,b)=>dir*String(a[field]).localeCompare(String(b[field])));const gone=rows.filter(n=>!n.keep);rows=[...kept,...gone]}
else if(op.op==='dedupe'){const seen=new Set();rows.forEach(n=>{if(!n.keep)return;if(seen.has(n.nodeKey))n.keep=false;else seen.add(n.nodeKey)})}
else if(op.op){error='不支持的规则：'+op.op;break}}
return {rows,error}}
function renderRulesPreview(){const ta=document.getElementById('opsJson');const summary=document.getElementById('ruleSummary');const box=document.getElementById('ruleRows');const impact=document.getElementById('ruleImpact');if(!ta||!summary||!box||!impact)return;let ops=[];try{const parsed=JSON.parse(ta.value||'[]');if(!Array.isArray(parsed))throw new Error('必须为 JSON 数组');ops=parsed}catch(e){summary.textContent='规则 JSON 格式有误';box.innerHTML='<div class="rules-row"><span class="raw">'+esc(e.message)+'</span><span class="out"></span></div>';return}
const result=previewOperators(sourceNodes,ops);const kept=result.rows.filter(r=>r.keep);const dropped=result.rows.length-kept.length;const changed=kept.filter(r=>r.name!==r.raw);summary.textContent=result.error?result.error:('保留 '+kept.length+' 个，过滤 '+dropped+' 个，改名 '+changed.length+' 个');
const only=document.getElementById('onlyChanged')?.checked;const visible=result.rows.filter(r=>!only||!r.keep||r.name!==r.raw);box.innerHTML=visible.length?visible.map(r=>'<div class="rules-row"><span class="raw">'+esc(r.raw)+'</span><span class="out'+(r.keep?'':' gone')+'">'+(r.keep?esc(r.name):'已过滤')+'</span></div>').join(''):'<div class="rules-row"><span class="raw">'+(only?'没有变化的节点':'暂无节点')+'</span><span class="out"></span></div>';
const affected=sourceOutputs.filter(o=>{try{const sel=JSON.parse(o.selection_json||'{}');return Array.isArray(sel.sources)&&sel.sources.map(Number).includes(id)}catch{return false}});const names=affected.map(o=>String(o.name));let text=names.length?('保存后会影响 '+names.length+' 个出口：'+names.join('、')+'。'):'还没有出口引用这个源。';if(names.length&&kept.length===0)text+=' 处理结果没有可用节点，这些出口将无法下发。';impact.textContent=text}
Promise.all([api('/admin/api/sources/'+id),api('/admin/api/outputs')]).then(([sj,oj])=>{sourceNodes=Array.isArray(sj.nodes)?sj.nodes:[];sourceOutputs=Array.isArray(oj.outputs)?oj.outputs:[];renderRulesPreview()}).catch(e=>{const summary=document.getElementById('ruleSummary');if(summary)summary.textContent=e.message});
document.getElementById('opsJson')?.addEventListener('input',renderRulesPreview);document.getElementById('onlyChanged')?.addEventListener('change',renderRulesPreview);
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
                    <label>自定义规则 customRules（JSON 数组，支持 default 指定首选成员）</label>
                    <textarea id="tplRules" rows={7} style="font-family:ui-monospace,Menlo,monospace;font-size:13px">[]</textarea>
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
function presetValue(){const r=document.querySelector('input[name=tplPreset]:checked');return r?r.value:'balanced'}
function setPreset(v){document.querySelectorAll('input[name=tplPreset]').forEach(r=>r.checked=r.value===v)}
function markPicked(id){document.querySelectorAll('.tpl-card').forEach(b=>b.classList.toggle('on',b.dataset.id===String(id)))}
function fillTemplate(t){if(!t)return;document.getElementById('tplId').value=t.id;document.getElementById('tplVersion').value=t.version;document.getElementById('tplName').value=t.name;setPreset(t.base_preset);document.getElementById('tplCountry').checked=Number(t.group_by_country)===1;document.getElementById('tplAuto').checked=Number(t.auto_select)===1;document.getElementById('tplDefault').checked=Number(t.is_default)===1;document.getElementById('tplRules').value=t.custom_rules_json||'[]';document.getElementById('tplFormTitle').textContent='编辑模板';markPicked(t.id);renderTemplatePreview()}
document.querySelectorAll('.tpl-card').forEach(b=>b.onclick=()=>fillTemplate(templates.find(x=>String(x.id)===b.dataset.id)));
document.getElementById('tplNewBtn').onclick=()=>{document.getElementById('tplId').value='';document.getElementById('tplVersion').value='';document.getElementById('tplName').value='';setPreset('balanced');document.getElementById('tplCountry').checked=true;document.getElementById('tplAuto').checked=true;document.getElementById('tplDefault').checked=false;document.getElementById('tplRules').value='[]';document.getElementById('tplFormTitle').textContent='新建模板';markPicked('');renderTemplatePreview()};
document.querySelectorAll('.tpl-del').forEach(b=>b.onclick=async()=>{if(!confirm('确定删除这个模板？'))return;try{await api('/admin/api/templates/'+b.dataset.id,{method:'DELETE'});location.reload()}catch(e){alert(e.message)}});
function tplBody(){return {name:document.getElementById('tplName').value.trim(),base_preset:presetValue(),group_by_country:document.getElementById('tplCountry').checked,auto_select:document.getElementById('tplAuto').checked,is_default:document.getElementById('tplDefault').checked,custom_rules_json:document.getElementById('tplRules').value.trim()||'[]'}}
document.getElementById('tplSave').onclick=async()=>{const m=document.getElementById('tplMsg');try{const id=document.getElementById('tplId').value;if(id){await api('/admin/api/templates/'+id,{method:'PUT',body:JSON.stringify({...tplBody(),version:Number(document.getElementById('tplVersion').value||1)})})}else{await api('/admin/api/templates',{method:'POST',body:JSON.stringify(tplBody())})}location.reload()}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
let tplPreviewTimer=null;
async function renderTemplatePreview(){const box=document.getElementById('tplPreview');const meta=document.getElementById('tplPreviewMeta');if(!box||!meta)return;try{const j=await api('/admin/api/templates/preview',{method:'POST',body:JSON.stringify({...tplBody(),templateId:document.getElementById('tplId').value?Number(document.getElementById('tplId').value):undefined})});meta.textContent='共 '+j.groups.length+' 个分组，用 '+j.nodeCount+' 个节点预览';box.innerHTML=j.groups.map(g=>'<div class="tpl-preview-row"><span>'+esc(g.name)+'</span><span>'+g.members.length+' 个</span></div>').join('')}catch(e){meta.textContent='预览失败';box.innerHTML='<p class=err>'+esc(e.message)+'</p>'}}
function schedulePreview(){if(tplPreviewTimer)clearTimeout(tplPreviewTimer);tplPreviewTimer=setTimeout(renderTemplatePreview,250)}
document.getElementById('tplPreviewBtn').onclick=renderTemplatePreview;
document.getElementById('tplRules').addEventListener('input',schedulePreview);
['tplName','tplAuto','tplCountry','tplDefault'].forEach(id=>document.getElementById(id).addEventListener('input',schedulePreview));
document.querySelectorAll('input[name=tplPreset]').forEach(r=>r.addEventListener('change',schedulePreview));
const initial=templates.find(x=>Number(x.is_default)===1)||templates[0];if(initial)fillTemplate(initial);else renderTemplatePreview();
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
            <div class="card" id="previewBox" style="display:none"><h3 style="margin-top:0">配置预览</h3><pre class="code" id="previewText"></pre></div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
document.querySelectorAll('.out-toggle').forEach(b=>b.onclick=()=>{const item=b.closest('.out-item');if(!item)return;const open=item.classList.toggle('open');b.setAttribute('aria-expanded',String(open));b.textContent=open?'收起':'展开更多'});
document.querySelectorAll('.out-act').forEach(b=>b.onclick=async()=>{const id=b.dataset.id;const box=document.querySelector('.out-result[data-id="'+id+'"]');const show=html=>{box.innerHTML=html};
try{
if(b.dataset.act==='preview'){const j=await api('/admin/api/outputs/'+id+'/preview',{method:'POST',body:'{}'});document.getElementById('previewBox').style.display='block';document.getElementById('previewText').textContent=j.text;window.scrollTo(0,document.body.scrollHeight)}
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

function renderOutputEditPage(output: Row, sources: Row[], templates: Row[], allNodes: Array<{ sourceId: number; sourceName: string; name: string; country: string; nodeKey: string; proto: string }>) {
    let selection: { sources?: number[]; mode?: string; pins?: string[]; keyword?: string; excludeKeyword?: string } = {};
    try { selection = JSON.parse(String(output.selection_json ?? '{}')); } catch { selection = {}; }
    const selectedSources = new Set((selection.sources ?? []).map(Number));
    const pins = new Set(selection.pins ?? []);
    const mode = selection.mode ?? 'all';
    const currentKeys = new Set(allNodes.map(node => node.nodeKey));
    const stalePins = [...pins].filter(pin => !currentKeys.has(pin));
    const gib = output.quota_limit_bytes ? (Number(output.quota_limit_bytes) / 1073741824).toFixed(2) : '50';
    return (
        <Shell title="编辑出口" active="outputs">
            <p><a href="/admin/outputs">← 返回订阅出口</a></p>
            <h1>编辑出口</h1>
            <p class="lead">格式 {String(output.format)} 创建后不可修改；其余项保存后会在下次拉取时更新。Token 不在此页更换，需要时到出口列表点“重新生成链接”。</p>
            <div class="card">
                <input type="hidden" id="outId" value={String(output.id)} />
                <input type="hidden" id="outVersion" value={String(output.version)} />
                <label>出口名称</label><input id="outName" value={String(output.name)} />
                <label>启用状态</label>
                <select id="outEnabled"><option value="1" selected={Number(output.enabled) === 1}>启用</option><option value="0" selected={Number(output.enabled) !== 1}>停用</option></select>
                <label>策略模板</label>
                <select id="outTemplate">{templates.map(t => <option value={String(t.id)} selected={Number(output.policy_template_id) === Number(t.id)}>{String(t.name)}</option>)}</select>
                <h3>订阅源</h3>
                {sources.map(source => <label style="color:var(--ink)"><input type="checkbox" class="src-check" value={String(source.id)} checked={selectedSources.has(Number(source.id))} style="width:auto" /> {String(source.name)} <span class="sub">{Number(source.node_count ?? 0)} 个节点</span></label>)}
                <h3>选节点</h3>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="all" checked={mode === 'all'} style="width:auto" /> 全部节点</label>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="filter" checked={mode === 'filter'} style="width:auto" /> 按名称筛选</label>
                <div class="row">
                    <div><label>名称包含</label><input id="kwInclude" value={String(selection.keyword ?? '')} /></div>
                    <div><label>名称不包含</label><input id="kwExclude" value={String(selection.excludeKeyword ?? '')} /></div>
                </div>
                <label style="color:var(--ink)"><input type="radio" name="selMode" value="pins" checked={mode === 'pins'} style="width:auto" /> 手动选择</label>
                <div>
                    {allNodes.map(node => (
                        <label style="color:var(--ink);display:block" data-source-id={String(node.sourceId)}>
                            <input type="checkbox" class="pin-check" value={node.nodeKey} checked={pins.has(node.nodeKey)} style="width:auto" />{' '}
                            <span class="badge">{node.country}</span> {node.name} <span class="sub">{node.proto} · {node.sourceName}</span>
                        </label>
                    ))}
                    {allNodes.length === 0 && <p class="sub">暂无可选节点。</p>}
                </div>
                {stalePins.length > 0 && (
                    <div>
                        <h3>已失效的手选节点（{stalePins.length}）</h3>
                        <p class="sub">这些节点当前不在任何启用源中。默认保留选择，节点恢复后会自动重新命中；取消勾选才会移除。</p>
                        {stalePins.map(pin => (
                            <label style="color:var(--ink);display:block">
                                <input type="checkbox" class="pin-check-stale" value={pin} checked style="width:auto" />{' '}
                                <span class="warn">已失效</span> <span class="mono">{pin.slice(0, 12)}…</span>
                            </label>
                        ))}
                    </div>
                )}
                <h3>用量与配额</h3>
                <div class="row">
                    <div><label>限额方式</label>
                        <select id="quotaMode">
                            <option value="none" selected={String(output.quota_mode) === 'none'}>不限制</option>
                            <option value="pulls" selected={String(output.quota_mode) === 'pulls'}>限制拉取次数</option>
                            <option value="upstream" selected={String(output.quota_mode) === 'upstream'}>跟随机场用量</option>
                        </select></div>
                    <div><label>周期</label><select id="quotaPeriod"><option value="monthly" selected={String(output.quota_period) === 'monthly'}>每月</option><option value="total" selected={String(output.quota_period) === 'total'}>总量</option></select></div>
                    <div><label>次数上限</label><input id="quotaLimit" type="number" value={output.quota_limit ? String(output.quota_limit) : '100'} /></div>
                    <div><label>用量上限（GiB）</label><input id="quotaGiB" type="number" value={gib} /></div>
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
                <p id="editMsg"></p>
                <p><button class="btn yellow" id="saveOutBtn" type="button">保存修改</button> <a class="btn ghost" href="/admin/outputs">取消</a></p>
            </div>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const airportEnabledIds=new Set(${JSON.stringify(sources.filter(s => s.kind === 'airport' && Number(s.enabled) === 1).map(s => Number(s.id)))});
function syncUserinfo(resetMode){const selected=new Set([...document.querySelectorAll('.src-check:checked')].map(x=>x.value));const sel=document.getElementById('userinfoSource');const current=sel.value;let valid=false;[...sel.options].forEach(o=>{if(!o.value)return;const keep=selected.has(o.value)&&airportEnabledIds.has(Number(o.value));o.hidden=!keep;o.disabled=!keep;if(keep&&o.value===current)valid=true});if(current&&!valid){sel.value='';if(resetMode)document.getElementById('userinfoMode').value='none'}}
document.querySelectorAll('.src-check').forEach(x=>x.onchange=()=>{if(!x.checked){document.querySelectorAll('.pin-check').forEach(p=>{const label=p.closest('label');if(label&&label.dataset.sourceId===x.value)p.checked=false})}syncUserinfo(true)});
document.getElementById('userinfoMode').onchange=()=>syncUserinfo(false);
syncUserinfo(false);
let dirty=false;document.querySelectorAll('input,select,textarea').forEach(el=>el.addEventListener('input',()=>{dirty=true}));document.querySelectorAll('input,select,textarea').forEach(el=>el.addEventListener('change',()=>{dirty=true}));
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=''}});
document.getElementById('saveOutBtn').onclick=async()=>{const m=document.getElementById('editMsg');try{
const mode=document.querySelector('input[name=selMode]:checked').value;
const selection={sources:[...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value)),mode};
if(mode==='pins')selection.pins=[...document.querySelectorAll('.pin-check:checked,.pin-check-stale:checked')].map(x=>x.value);
if(mode==='filter'){selection.keyword=document.getElementById('kwInclude').value.trim();selection.excludeKeyword=document.getElementById('kwExclude').value.trim()}
const quotaMode=document.getElementById('quotaMode').value;const gib=Number(document.getElementById('quotaGiB').value||0);
const body={version:Number(document.getElementById('outVersion').value||1),name:document.getElementById('outName').value.trim(),enabled:document.getElementById('outEnabled').value==='1',selection,policyTemplateId:document.getElementById('outTemplate').value?Number(document.getElementById('outTemplate').value):null,quotaMode,quotaPeriod:document.getElementById('quotaPeriod').value,quotaLimit:quotaMode==='pulls'?Number(document.getElementById('quotaLimit').value||0):null,quotaLimitBytes:quotaMode==='upstream'?Math.floor(gib*1073741824):null,userinfoMode:document.getElementById('userinfoMode').value,userinfoSourceId:document.getElementById('userinfoSource').value?Number(document.getElementById('userinfoSource').value):null};
await api('/admin/api/outputs/'+document.getElementById('outId').value,{method:'PUT',body:JSON.stringify(body)});
dirty=false;
location.href='/admin/outputs';
}catch(e){m.innerHTML='<span class=err>'+esc(e.message)+'</span>'}};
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

/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { CryptoBox, hmacHex, randomToken, sha256Hex, timingSafeEqual } from './crypto.js';
import { buildSubscriptionNameHeaders, handleSubPull, userinfoHeader } from './gateway.js';
import { refreshSource, acceptPendingSource, discardPendingSource, rebuildSnapshotFieldsFromRaw, rebuildSnapshotFromCurrentContent, runScheduledRefresh, ConflictError, RefreshError } from './refresh.js';
import { classifyPreviewGroups, renderFromNodesAndTemplate, renderWithStats, parseClashGroups, parseSingboxGroups, parseSurgeGroups } from './render.js';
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
    deleteSourceAndInvalidateOutputs, deleteTemplateIfUnreferenced, ensureSeedTemplates, getOutputById, getPrevCache, getSource, getTemplate, listOutputs, listPulls, listSources, listTemplates,
    getAppSettings, nowSeconds, periodKeyFor, quotaCount, recordRotatedTokenHistory, reserveLoginAttempt, resetLoginFailures, setAppSettings,
    saveSourceOperatorsAndClaim, templateReferenceCount, updateSource, updateTemplate, type Row,
    updateOutputCas, updateOutputPinMetaCas, updateSourceAndInvalidateOutputs,
} from './store.js';
import { Shell } from './ui.js';
import { CSS } from './ui/css.js';
import { renderLandingPage } from './pages/landing.js';
import { renderLoginPage } from './pages/login.js';
import { renderOverviewPage } from './pages/overview.js';
import { renderSourcesPage } from './pages/sources.js';
import { renderSourceDetailPage } from './pages/source-detail.js';
import { renderTemplatesPage } from './pages/templates.js';
import { renderOutputsPage } from './pages/outputs.js';
import { renderNewOutputPage } from './pages/output-new.js';
import { renderOutputDetailPage } from './pages/output-detail.js';
import { renderOutputEditPage, type EditNode } from './pages/output-edit.js';
import { renderPullsPage } from './pages/pulls.js';
import { renderSettingsPage } from './pages/settings.js';
import { parseTraffic, trafficUsed } from './ui/format.js';
import type { AppSettings, D1DatabaseLike, HangarEnv, HangarSourceOperator, NormalizedNode, OutputFormat } from './types.js';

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

function dailyBudgetLimit(env: HangarEnv): number {
    const raw = Number(env.CRON_BATCH_LIMIT ?? 1);
    const batch = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 10) : 1;
    return HANGAR_LIMITS.cronDailyRuns * batch;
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

async function readSettings(db: D1DatabaseLike): Promise<AppSettings> {
    const stored = await getAppSettings(db).catch(() => ({} as Record<string, string>));
    return {
        default_format: (['clash', 'singbox', 'surge', 'v2ray'].includes(stored.default_format ?? '') ? stored.default_format : 'clash') as AppSettings['default_format'],
        default_refresh_minutes: [0, 60, 120, 240, 360, 720, 1440].includes(Number(stored.default_refresh_minutes)) ? Number(stored.default_refresh_minutes) : 360,
        default_template_id: stored.default_template_id ? Number(stored.default_template_id) : null,
    };
}

async function buildQuotaInfo(db: D1DatabaseLike, outputs: Row[]): Promise<Map<number, { text: string; pct: number | null }>> {
    const map = new Map<number, { text: string; pct: number | null }>();
    const gb = (v: number) => `${(v / 1073741824).toFixed(1)} GiB`;
    for (const o of outputs) {
        const id = Number(o.id);
        if (String(o.quota_mode) === 'pulls') {
            const limit = positiveSafeInteger(o.quota_limit) ?? 0;
            const used = limit ? await quotaCount(db, id, periodKeyFor(String(o.quota_period ?? 'monthly'))).catch(() => 0) : 0;
            map.set(id, {
                text: `${String(o.quota_period) === 'total' ? '累计' : '每月'}拉取 · ${used} / ${limit || '—'} 次`,
                pct: limit ? Math.min(100, Math.round((used / limit) * 100)) : null,
            });
        } else if (String(o.quota_mode) === 'upstream') {
            const limitBytes = Number(o.quota_limit_bytes ?? 0);
            const srcId = o.userinfo_source_id ? Number(o.userinfo_source_id) : 0;
            const src = srcId ? await getSource(db, srcId, true).catch(() => null) : null;
            const t = src ? parseTraffic(src) : null;
            const used = t ? trafficUsed(t) : null;
            map.set(id, {
                text: used !== null && limitBytes > 0 ? `${src ? String(src.name) : '绑定机场'}用量 · ${gb(used)} / ${gb(limitBytes)}` : `跟随${src ? String(src.name) : '机场'}用量`,
                pct: used !== null && limitBytes > 0 ? Math.min(100, Math.round((used / limitBytes) * 100)) : null,
            });
        } else {
            map.set(id, { text: '不限制拉取', pct: null });
        }
    }
    return map;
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

    app.get('/', (c) => c.html(renderLandingPage()));

    app.get('/hangar.css', (c) => new Response(CSS, { headers: { 'content-type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } }));

    app.get('/login', (c) => c.html(renderLoginPage()));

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
                try { nodes = JSON.parse(String(source.nodes_json)) as NormalizedNode[]; } catch { continue; }
                const count = filterNodesForSelection(nodes, selection).length;
                if (count > 0) entries.push({ sourceId, count });
            }
            contributions.set(Number(output.id), entries);
        }
        return c.html(renderOverviewPage({ sources, outputs, pulls, statuses, contributions, budget: dailyBudget(sources), budgetLimit: dailyBudgetLimit(c.env as HangarEnv) }));
    });

    app.get('/admin/sources', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const outputs = await listOutputs(db);
        const supply = new Map<number, string[]>();
        for (const o of outputs) {
            for (const sid of new Set(selectionSourceIds(parseOutputSelection(o.selection_json)))) {
                const list = supply.get(sid) ?? [];
                list.push(String(o.name));
                supply.set(sid, list);
            }
        }
        const settings = await readSettings(db);
        return c.html(renderSourcesPage({ sources, budget: dailyBudget(sources), budgetLimit: dailyBudgetLimit(c.env as HangarEnv), supply, defaultRefreshMinutes: settings.default_refresh_minutes }));
    });

    app.get('/admin/sources/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const source = await getSource(db, id, true);
        if (!source) return c.html(<Shell title="订阅源不存在" active="sources"><h1>订阅源不存在</h1><p><a href="/admin/sources">返回订阅源</a></p></Shell>, 404);
        let nodes: NormalizedNode[] = [];
        try { nodes = source.nodes_json ? JSON.parse(String(source.nodes_json)) as NormalizedNode[] : []; } catch { nodes = []; }
        let diff: { oldCount?: number; newCount?: number; dropped?: string[]; added?: string[] } | null = null;
        try { diff = source.pending_diff_summary ? JSON.parse(String(source.pending_diff_summary)) : null; } catch { diff = null; }
        const affectedOutputs = (await listOutputs(db))
            .filter(o => selectionSourceIds(parseOutputSelection(o.selection_json)).includes(id))
            .map(o => ({ id: Number(o.id), name: String(o.name) }));
        return c.html(renderSourceDetailPage({ source, nodes, affectedOutputs, diff }));
    });

    app.get('/admin/templates', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const templates = await listTemplates(db);
        const outputs = (await listOutputs(db)).map(o => ({
            id: Number(o.id), name: String(o.name),
            policy_template_id: o.policy_template_id ? Number(o.policy_template_id) : null,
            format: String(o.format),
        }));
        return c.html(renderTemplatesPage({ templates, outputs }));
    });

    app.get('/admin/outputs', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const outputs = await listOutputs(db);
        const sources = await listSources(db);
        const statuses = new Map<number, Awaited<ReturnType<typeof deriveOutputStatus>>>();
        for (const output of outputs) statuses.set(Number(output.id), await deriveOutputStatus(db, output));
        const sourceNames = new Map(sources.map(s => [Number(s.id), String(s.name)]));
        const quotaInfo = await buildQuotaInfo(db, outputs);
        return c.html(renderOutputsPage({ outputs, statuses, sourceNames, quotaInfo }));
    });

    app.get('/admin/outputs/new', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const sources = await listSources(db);
        const templates = await listTemplates(db);
        const defaults = await readSettings(db);
        let clone: import('./pages/output-new.js').CloneConfig | null = null;
        const cloneId = Number(c.req.query('clone') ?? 0);
        if (cloneId > 0) {
            const original = await getOutputById(db, cloneId);
            if (original) {
                const recovered = await recoverOutputPinMeta(db, original);
                clone = {
                    name: `${String(original.name)} 副本`,
                    format: String(original.format),
                    selection: recovered,
                    policyTemplateId: original.policy_template_id ? Number(original.policy_template_id) : null,
                    quotaMode: String(original.quota_mode ?? 'none'),
                    quotaPeriod: String(original.quota_period ?? 'monthly'),
                    quotaLimit: original.quota_limit ? Number(original.quota_limit) : null,
                    quotaLimitBytes: original.quota_limit_bytes ? Number(original.quota_limit_bytes) : null,
                    userinfoMode: String(original.userinfo_mode ?? 'none'),
                    userinfoSourceId: original.userinfo_source_id ? Number(original.userinfo_source_id) : null,
                };
            }
        }
        return c.html(renderNewOutputPage({ sources, templates, defaults, clone }));
    });

    app.get('/admin/outputs/:id', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const id = Number(c.req.param('id'));
        const output = await getOutputById(db, id);
        if (!output) return c.html(<Shell title="出口不存在" active="outputs"><h1>出口不存在</h1><p><a href="/admin/outputs">返回订阅出口</a></p></Shell>, 404);
        const tplRow = output.policy_template_id ? await getTemplate(db, Number(output.policy_template_id)) : null;
        output.template_name = tplRow ? String(tplRow.name) : null;
        const diagnosis = await deriveOutputStatus(db, output);
        const pulls = await listPulls(db, id, 50);
        const quotaInfo = (await buildQuotaInfo(db, [output])).get(id) ?? { text: '不限制拉取', pct: null };
        const selection = parseOutputSelection(output.selection_json);
        const sourceNames = new Map<number, string>();
        const contributions: Array<{ sourceId: number; count: number }> = [];
        for (const sid of new Set(selectionSourceIds(selection))) {
            const full = await getSource(db, sid, true);
            if (full) sourceNames.set(sid, String(full.name));
            if (!full || Number(full.enabled) !== 1 || !isSourceContentCurrent(full) || !full.nodes_json) continue;
            try {
                const nodes = JSON.parse(String(full.nodes_json)) as NormalizedNode[];
                const count = filterNodesForSelection(nodes, selection).length;
                if (count > 0) contributions.push({ sourceId: sid, count });
            } catch { /* ignore broken snapshot */ }
        }
        let stalePins: Awaited<ReturnType<typeof stalePinDetails>> = [];
        try {
            if (selection.mode === 'pins' && Array.isArray(selection.pins)) {
                const nodes = await loadNodesForSelection(db, { sources: selection.sources ?? [], mode: 'all' });
                const rawNames = await loadRawNameMapForSources(db, selectionSourceIds(selection));
                const candidates = nodes.map(node => ({
                    ...node,
                    rawName: rawNames.get(node.nodeKey) ?? (typeof node.proxy?.tag === 'string' && node.proxy.tag ? node.proxy.tag : node.name),
                }));
                stalePins = stalePinDetails(selection, candidates);
            }
        } catch { stalePins = []; }
        const selectionModeText = selection.mode === 'pins'
            ? `手动选择 ${Array.isArray(selection.pins) ? selection.pins.length : 0} 个`
            : selection.mode === 'filter'
                ? [selection.keyword ? `包含「${selection.keyword}」` : '', selection.excludeKeyword ? `不包含「${selection.excludeKeyword}」` : ''].filter(Boolean).join('，') || '按名称筛选'
                : '全部节点';
        return c.html(renderOutputDetailPage({ output, diagnosis, quotaInfo, pulls, sourceNames, contributions, stalePins, selectionModeText }));
    });

    app.get('/admin/outputs/:id/edit', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const output = await getOutputById(db, Number(c.req.param('id')));
        if (!output) return c.html(<Shell title="出口不存在" active="outputs"><h1>出口不存在</h1><p><a href="/admin/outputs">返回订阅出口</a></p></Shell>, 404);
        const recoveredSelection = await recoverOutputPinMeta(db, output);
        output.selection_json = JSON.stringify(recoveredSelection);
        const sources = await listSources(db);
        const templates = await listTemplates(db);
        const allNodes: EditNode[] = [];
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
        return c.html(renderOutputEditPage({ output, sources, templates, allNodes, rebindNodes }));
    });

    app.get('/admin/pulls', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const filter = c.req.query('status') ?? 'all';
        const outputFilter = c.req.query('output') ?? 'all';
        const hours = [0, 1, 24, 168, 720].includes(Number(c.req.query('hours') ?? 0)) ? Number(c.req.query('hours') ?? 0) : 0;
        const sinceTs = hours > 0 ? nowSeconds() - hours * 3600 : 0;
        const pulls = await listPulls(db, outputFilter !== 'all' ? Number(outputFilter) : undefined, 200, filter !== 'all' ? filter : undefined, sinceTs);
        const outputs = (await listOutputs(db)).map(o => ({ id: Number(o.id), name: String(o.name) }));
        return c.html(renderPullsPage({ pulls, filter, outputs, outputFilter, hours }));
    });

    app.get('/admin/settings', async (c) => {
        const db = (c.env as HangarEnv).DB!;
        const settings = await readSettings(db);
        const templates = await listTemplates(db);
        return c.html(renderSettingsPage({ settings, templates }));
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
            dailyBudgetLimit: dailyBudgetLimit(c.env as HangarEnv),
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
        const budgetLimit = dailyBudgetLimit(env);
        return c.json({ source, refresh, dailyBudget: Math.round(budget * 10) / 10, dailyBudgetLimit: budgetLimit, overBudget: budget > budgetLimit }, 201 as never);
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
        const result = await deleteTemplateIfUnreferenced(db, id);
        if (result === 'referenced') {
            const refs = await templateReferenceCount(db, id);
            return jsonError(c, 409, `Template is used by ${refs} output(s)`, { references: refs });
        }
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
            const rawGroups = format === 'v2ray' ? [] : format === 'singbox' ? parseSingboxGroups(stats.text) : format === 'surge' ? parseSurgeGroups(stats.text) : parseClashGroups(stats.text);
            const groups = format === 'v2ray' ? [] : classifyPreviewGroups(rawGroups, template);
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
        const bindingUnchanged = nextUserinfoMode === String(existing.userinfo_mode)
            && String(nextSource ?? '') === String(existing.userinfo_source_id ?? '')
            && !(nextQuotaMode === 'upstream' && String(existing.quota_mode) !== 'upstream');
        const boundStillSelected = !nextSource || nextSourceIds.includes(nextSource);
        if (selectionChanged || userinfoChanged || body.quotaMode !== undefined) {
            // An unchanged binding to a since-disabled airport is valid
            // legacy config (soft limit fails open); only validate when
            // the user actually changes the binding. Removing the bound
            // source from the selection still fails loudly.
            if (!(bindingUnchanged && boundStillSelected)) {
                const pinnedError = await validatePinnedUserinfoSource(db, nextUserinfoMode, nextSource, nextSourceIds);
                if (pinnedError) return jsonError(c, 400, pinnedError);
            }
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
        const expiresAt = nowSeconds() + 7 * 24 * 3600;
        // Record history BEFORE the CAS rotation (current token plus any
        // still-valid legacy prev): a lost write must abort the rotation
        // rather than silently shorten the 410 window. Rows left behind
        // by a failed CAS are harmless — the current token always wins.
        try {
            await recordRotatedTokenHistory(db, id, String(existing.token_hash), expiresAt);
            const prevHash = existing.prev_token_hash ? String(existing.prev_token_hash) : '';
            const prevExpiresAt = Number(existing.prev_token_expires_at ?? 0);
            if (prevHash && prevExpiresAt > nowSeconds()) {
                await recordRotatedTokenHistory(db, id, prevHash, prevExpiresAt);
            }
        } catch {
            return jsonError(c, 500, 'Failed to record token history; rotation aborted');
        }
        const updated = await updateOutputCas(db, id, {
            prev_token_hash: String(existing.token_hash),
            prev_token_expires_at: expiresAt,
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
        const previewBody = await readJson<{ fresh?: boolean }>(c).catch(() => ({} as { fresh?: boolean }));
        const forceFresh = previewBody.fresh === true;
        let cachePath = 'none';
        let deliveredText: string | null = null;
        try {
            const preflight = await preflightOutput(db, output);
            if (preflight.kind === 'ready') {
                const prevRow = await getPrevCache(db, Number(output.id));
                const cache = assessOutputCache(output, preflight.cacheKey!, nowSeconds(), prevRow);
                if (!forceFresh && cache.cacheHit && cache.currentBody !== null) {
                    cachePath = 'hit';
                    deliveredText = cache.currentBody;
                } else if (cache.delivery === 'render') {
                    cachePath = 'lazy';
                } else if (!forceFresh && cache.delivery === 'prev' && cache.lastGoodBody !== null) {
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
            ...buildSubscriptionNameHeaders(String(output.name ?? ''), format),
        };
        if (userinfo) headers['subscription-userinfo'] = userinfo;
        const rawGroups = format === 'v2ray' ? [] : format === 'clash' ? parseClashGroups(text) : format === 'singbox' ? parseSingboxGroups(text) : parseSurgeGroups(text);
        return c.json({
            format, bytes, nodeCount: nodes.length, sourceCount: selectionSourceIds(selection).length,
            text, groups: format === 'v2ray' ? [] : classifyPreviewGroups(rawGroups, template),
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
        // record, no cache write) so format incompatibility, size-limit and
        // render failures surface here instead of on the client's first
        // pull. A dry-run failure only blocks the headline status when the
        // delivery path actually needs a fresh render; serving the current
        // cache or the previous cache stays a 200 with render.ok=false.
        const format = String(output.format) as OutputFormat;
        const dummyTemplate: TemplateSpec = { base_preset: 'minimal', selected_rules_json: null, group_by_country: false, auto_select: false, custom_rules_json: '[]' };
        let render: Record<string, unknown> = { ok: false, error: 'render_unavailable' };
        let cacheDelivery = 'hit';
        try {
            const preflight = await preflightOutput(db, output);
            if (preflight.kind === 'ready') {
                const prevRow = await getPrevCache(db, Number(output.id));
                cacheDelivery = assessOutputCache(output, preflight.cacheKey!, nowSeconds(), prevRow).delivery;
                const stats = await renderWithStats(preflight.nodes, preflight.template ?? dummyTemplate, format);
                const bytes = new TextEncoder().encode(stats.text).byteLength;
                render = bytes > HANGAR_LIMITS.maxRenderedCacheBytes
                    ? { ok: false, error: 'Rendered output exceeds the size limit', bytes, exported: stats.exported, dropped: stats.dropped.slice(0, 20), droppedCount: stats.dropped.length }
                    : {
                        ok: true,
                        bytes,
                        exported: stats.exported,
                        dropped: stats.dropped.slice(0, 20),
                        droppedCount: stats.dropped.length,
                    };
            }
        } catch (error) {
            render = { ok: false, error: error instanceof Error ? error.message : 'render_failed' };
        }
        const renderBlocks = render.ok !== true && cacheDelivery === 'render';
        return c.json({
            status: renderBlocks ? 503 : 200,
            reason: renderBlocks ? 'render_failed' : derived.reason,
            nodeCount: derived.nodeCount,
            cacheState: String(output.cache_state ?? ''),
            detail: derived.detail,
            alerts: derived.alerts,
            render,
            cacheDelivery,
            lastRealPull,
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
            const bytes = new TextEncoder().encode(stats.text).byteLength;
            if (bytes > HANGAR_LIMITS.maxRenderedCacheBytes) {
                return jsonError(c, 413, 'Rendered output exceeds the size limit', {
                    format, nodeCount: nodes.length, exported: stats.exported,
                    dropped: stats.dropped.slice(0, 50), droppedCount: stats.dropped.length, bytes,
                });
            }
            return c.json({ format, nodeCount: nodes.length, exported: stats.exported, dropped: stats.dropped.slice(0, 50), droppedCount: stats.dropped.length, bytes });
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
        const hours = Math.max(0, Number(c.req.query('hours') ?? 0) || 0);
        const pulls = await listPulls(db, undefined, 200, status && status !== 'all' ? status : undefined, hours > 0 ? nowSeconds() - hours * 3600 : 0);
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
        if (result.status === 200 && result.subscriptionName) {
            for (const [k, v] of Object.entries(buildSubscriptionNameHeaders(result.subscriptionName, result.format ?? 'v2ray'))) {
                c.header(k, v);
            }
        }
        return c.text(result.body, result.status as never);
    });

    return app;
}

export async function applyHangarMigrations(db: D1DatabaseLike): Promise<void> {
    await applyMigrations(db);
    await ensureSeedTemplates(db);
}

export { cleanupPulls };

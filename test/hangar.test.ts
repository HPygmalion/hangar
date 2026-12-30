import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import yaml from 'js-yaml';
import { CryptoBox, sha256Hex, timingSafeEqual } from '../src/hangar/crypto.js';
import { applyOperators } from '../src/hangar/operators.js';
import { normalizeProxies } from '../src/hangar/intake.js';
import { assertSafeUrl, SafeFetchError, safeFetchText } from '../src/hangar/safeFetch.js';
import { renderFromNodesAndTemplate } from '../src/hangar/render.js';
import { createHangarApp, applyHangarMigrations, deriveOutputStatus } from '../src/hangar/app.js';
import {
    claimRenderAndRotatePrev, createOutput, createTemplate, getPrevCache, listSources, quotaCount,
    tryConsumeQuota, updateOutputRenderCas, updateSourceWithClaimAndInvalidateOutputs, updateTemplate, type Row,
} from '../src/hangar/store.js';
import { handleSubPull } from '../src/hangar/gateway.js';
import { acceptPendingSource, refreshSource, runScheduledRefresh } from '../src/hangar/refresh.js';
import { randomToken } from '../src/hangar/crypto.js';
import type { D1DatabaseLike, D1PreparedStatement, HangarEnv, NormalizedNode } from '../src/hangar/types.js';

const TEST_ENV: HangarEnv = {
    ADMIN_PASSWORD: 'test-admin-password-only',
    SESSION_SECRET: 'test-session-secret-value',
    ENCRYPTION_KEY: 'test-encryption-key-value-32chars!',
};

function db(): D1DatabaseLike {
    return (env as unknown as { DB: D1DatabaseLike }).DB;
}

async function resetDb(): Promise<void> {
    const database = db();
    await applyHangarMigrations(database);
    for (const table of ['pulls', 'output_quota_usage', 'output_cache_prev', 'outputs', 'policy_templates', 'sources', 'login_rate_limits']) {
        await database.prepare(`DELETE FROM ${table}`).run();
    }
    await applyHangarMigrations(database);
}

function hangarEnv(): HangarEnv {
    return { ...TEST_ENV, DB: db() };
}

async function loginCookie(app: ReturnType<typeof createHangarApp>): Promise<string> {
    const res = await app.fetch(new Request('http://hangar.test/admin/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://hangar.test' },
        body: JSON.stringify({ password: TEST_ENV.ADMIN_PASSWORD }),
    }), hangarEnv());
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function makeNodes(prefix: string, count: number): Promise<NormalizedNode[]> {
    return normalizeProxies(Array.from({ length: count }, (_, index) => ({
        tag: `${prefix}-${String(index + 1).padStart(3, '0')}`,
        type: 'shadowsocks',
        server: `${prefix.toLowerCase().replace(/[^a-z0-9]/g, '') || 'node'}-${index + 1}.example.com`,
        server_port: 443,
        method: 'aes-128-gcm',
        password: 'pw',
    })));
}

async function insertSourceRow(database: D1DatabaseLike, input: {
    name: string;
    kind?: 'airport' | 'self';
    enabled?: number;
    refreshMinutes?: number;
    nodes?: NormalizedNode[];
    snapshotHash?: string;
    status?: string;
    nextDueAt?: number | null;
    lastFetchAt?: number | null;
}): Promise<number> {
    const nodes = input.nodes ?? await makeNodes(input.name, 1);
    const now = Math.floor(Date.now() / 1000);
    const row = await database.prepare(
        `INSERT INTO sources (name, kind, enabled, refresh_minutes, nodes_json, node_count, snapshot_hash, status, next_due_at, last_fetch_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).bind(
        input.name, input.kind ?? 'self', input.enabled ?? 1, input.refreshMinutes ?? 0,
        JSON.stringify(nodes), nodes.length, input.snapshotHash ?? `${input.name}-hash`,
        input.status ?? 'idle', input.nextDueAt ?? null, input.lastFetchAt ?? null, now, now
    ).first<{ id: number }>();
    if (!row) throw new Error('Failed to insert test source');
    return Number(row.id);
}

async function defaultTemplateId(database: D1DatabaseLike): Promise<number> {
    const row = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1 ORDER BY id ASC LIMIT 1').first<{ id: number }>();
    if (!row) throw new Error('Missing default template');
    return Number(row.id);
}

function shanghaiDateOffsetHour(dayOffset: number, hour: number): number {
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
    const values: Record<string, string> = {};
    for (const part of formatter.formatToParts(new Date())) {
        if (part.type !== 'literal') values[part.type] = part.value;
    }
    return Math.floor(Date.UTC(
        Number(values.year), Number(values.month) - 1, Number(values.day) + dayOffset, hour - 8, 10, 0
    ) / 1000);
}

async function createTestOutput(database: D1DatabaseLike, token: string, input: {
    sourceIds: number[];
    mode?: string;
    pins?: string[];
    keyword?: string;
    excludeKeyword?: string;
    format?: string;
    policyTemplateId?: number | null;
    quotaMode?: string;
    quotaLimit?: number | null;
    quotaLimitBytes?: number | null;
    userinfoMode?: string;
    userinfoSourceId?: number | null;
}): Promise<Row> {
    const policyTemplateId = input.policyTemplateId === undefined ? await defaultTemplateId(database) : input.policyTemplateId;
    const selection: Record<string, unknown> = { sources: input.sourceIds, mode: input.mode ?? 'all' };
    if (input.pins) selection.pins = input.pins;
    if (input.keyword !== undefined) selection.keyword = input.keyword;
    if (input.excludeKeyword !== undefined) selection.excludeKeyword = input.excludeKeyword;
    return createOutput(database, await sha256Hex(token), token.slice(-4), {
        name: 'Test output',
        format: input.format ?? 'clash',
        selection,
        policyTemplateId,
        quotaMode: input.quotaMode ?? 'none',
        quotaPeriod: 'monthly',
        quotaLimit: input.quotaLimit ?? null,
        quotaLimitBytes: input.quotaLimitBytes ?? null,
        userinfoMode: input.userinfoMode ?? 'none',
        userinfoSourceId: input.userinfoSourceId ?? null,
    });
}

function interceptFirst(database: D1DatabaseLike, queryPart: string, onCall: () => Promise<void>): D1DatabaseLike {
    let fired = false;
    return {
        prepare(query: string) {
            const base = database.prepare(query);
            if (!query.includes(queryPart)) return base;
            const wrap = (statement: D1PreparedStatement): D1PreparedStatement => ({
                bind(...values: unknown[]) { return wrap(statement.bind(...values)); },
                async first<T = Record<string, unknown>>() {
                    if (!fired) {
                        fired = true;
                        await onCall();
                    }
                    return statement.first<T>();
                },
                all<T = Record<string, unknown>>() { return statement.all<T>(); },
                run() { return statement.run(); },
            });
            return wrap(base);
        },
        batch(statements: D1PreparedStatement[]) { return database.batch(statements); },
    };
}

function interceptBatch(database: D1DatabaseLike, onCall: () => Promise<void>): D1DatabaseLike {
    let fired = false;
    return {
        prepare(query: string) { return database.prepare(query); },
        async batch(statements: D1PreparedStatement[]) {
            if (!fired) {
                fired = true;
                await onCall();
            }
            return database.batch(statements);
        },
    };
}

const SELF_TEXT = [
    'ss://YWVzLTEyOC1nY206cHdyZDE=@hk1.example.com:443#HK-01',
    'ss://YWVzLTEyOC1nY206cHdyZDI=@jp1.example.com:443#JP-01',
].join('\n');

describe('Hangar crypto', () => {
    it('encrypts with random IV and rejects AAD tampering', async () => {
        const box = new CryptoBox(TEST_ENV.ENCRYPTION_KEY!);
        const first = await box.encrypt('payload-secret', 'source:1:airport');
        const second = await box.encrypt('payload-secret', 'source:1:airport');
        expect(first).not.toBe(second);
        await expect(box.decrypt(first, 'source:1:airport')).resolves.toBe('payload-secret');
        await expect(box.decrypt(first, 'source:2:airport')).rejects.toThrow();
    });

    it('falls back to the previous key for decryption', async () => {
        const oldBox = new CryptoBox('old-key-value');
        const encrypted = await oldBox.encrypt('legacy', 'source:1:self');
        expect(encrypted.startsWith('v1:')).toBe(true);
        expect(encrypted.split(':')).toHaveLength(4);
        const rotated = new CryptoBox(TEST_ENV.ENCRYPTION_KEY!, 'old-key-value');
        await expect(rotated.decrypt(encrypted, 'source:1:self')).resolves.toBe('legacy');
    });

    it('compares hashes in constant time shape', async () => {
        const a = await sha256Hex('x');
        expect(timingSafeEqual(a, a)).toBe(true);
        expect(timingSafeEqual(a, await sha256Hex('y'))).toBe(false);
        expect(timingSafeEqual(a, 'short')).toBe(false);
    });
});

describe('Hangar operators', () => {
    it('detects country before rename operators run', async () => {
        const nodes = await normalizeProxies([
            { tag: '香港01 IEPL', type: 'shadowsocks', server: 'hk.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1' },
            { tag: '剩余流量 57G', type: 'shadowsocks', server: 'x.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw2' },
        ]);
        const processed = applyOperators(nodes, [
            { op: 'filter_exclude', value: '剩余流量' },
            { op: 'regex_replace', pattern: '\\s*IEPL', replacement: '' },
            { op: 'rename_template', template: 'HK-{name}' },
        ]);
        expect(processed).toHaveLength(1);
        expect(processed[0]?.country).toBe('HK');
        expect(processed[0]?.name).toContain('HK-');
    });

    it('rejects nested-quantifier regex patterns', () => {
        expect(() => applyOperators([], [{ op: 'filter_exclude', pattern: '(a+)+' }])).toThrow(/nested quantifiers/);
    });

    it('does not leak regex lastIndex state across consecutive nodes', async () => {
        const nodes = await normalizeProxies(['宣传A', '宣传B', '宣传C', 'HK-01'].map((tag, i) => ({
            tag, type: 'shadowsocks', server: `s${i}.example.com`, server_port: 443, method: 'aes-128-gcm', password: 'pw',
        })));
        const filtered = applyOperators(nodes, [{ op: 'filter_exclude', pattern: '宣传' }]);
        expect(filtered.map(n => n.name)).toEqual(['HK-01']);
    });

    it('strips newlines from node names before Surge rendering', async () => {
        const nodes = await normalizeProxies([{
            tag: 'HK-01\r\n[Rule]\r\nFINAL,DIRECT', type: 'shadowsocks', server: 'hk.example.com', server_port: 443,
            method: 'aes-128-gcm', password: 'pw',
        }]);
        expect(nodes[0]?.name).not.toContain('\n');
        const surge = await renderFromNodesAndTemplate(nodes, { base_preset: 'minimal', group_by_country: true, auto_select: true, custom_rules_json: '[]' }, 'surge');
        expect(surge.split('\n').filter(line => line.trim() === '[Rule]')).toHaveLength(1);
        expect(surge).not.toContain('\r');
    });

    it('skips disabled operators while keeping them in the saved chain', async () => {
        const nodes = await normalizeProxies([{
            tag: 'HK-Test', type: 'shadowsocks', server: 'hk.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw',
        }]);
        const result = applyOperators(nodes, [
            { op: 'rename_template', template: 'VIP-{name}', enabled: false },
            { op: 'rename_template', template: 'LIVE-{name}', enabled: true },
        ]);
        expect(result[0]?.name).toBe('LIVE-HK-Test');
    });
});

describe('Hangar safe fetch guards', () => {
    it('rejects IP literals, private hosts and embedded credentials', () => {
        expect(() => assertSafeUrl('http://93.184.216.34/sub')).toThrow(SafeFetchError);
        expect(() => assertSafeUrl('http://localhost:8787/admin')).toThrow(SafeFetchError);
        expect(() => assertSafeUrl('https://user:<MASKED_EMAIL_001>/sub')).toThrow(SafeFetchError);
        expect(() => assertSafeUrl('https://sub.example.com/feed')).not.toThrow();
    });

    it('blocks https-to-http downgrade redirects', async () => {
        const fetchFn = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://example.com/sub' } }));
        await expect(safeFetchText('https://example.com/sub', { fetchFn })).rejects.toMatchObject({ kind: 'redirect_blocked' });
    });

    it('cancels oversized streaming bodies', async () => {
        const fetchFn = vi.fn(async () => new Response('x'.repeat(64), { status: 200 }));
        await expect(safeFetchText('https://example.com/big', { fetchFn, maxBytes: 8 })).rejects.toMatchObject({ kind: 'payload_too_large' });
    });
});

describe('Hangar independent render entry', () => {
    it('renders all formats without any provider leak and groups renamed nodes by stored country', async () => {
        const nodes = await normalizeProxies([
            { tag: '香港 Provider-Leak-Node', type: 'shadowsocks', server: 'hk.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw' },
            { tag: 'JP-01', type: 'shadowsocks', server: 'jp.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw' },
        ]);
        const template = { base_preset: 'minimal', group_by_country: true, auto_select: true, custom_rules_json: '[]' };
        for (const format of ['clash', 'singbox', 'surge'] as const) {
            const out = await renderFromNodesAndTemplate(nodes, template, format);
            expect(out).not.toContain('proxy-providers');
            expect(out).not.toContain('outbound_providers');
            expect(out).not.toContain('airport-secret.example.com');
        }
        const clash = await renderFromNodesAndTemplate(nodes, template, 'clash');
        expect(clash).toContain('Hong Kong');
        const renamed = applyOperators(nodes, [{ op: 'rename_template', template: 'X-{name}' }]);
        const renamedClash = await renderFromNodesAndTemplate(renamed, template, 'clash');
        expect(renamedClash).toContain('Hong Kong');
        const v2ray = await renderFromNodesAndTemplate(nodes, template, 'v2ray');
        expect(v2ray).not.toContain('airport-secret.example.com');
    });
});

describe('Hangar app + D1 gateway', () => {
    it('fails closed without secrets', async () => {
        const app = createHangarApp();
        const res = await app.fetch(new Request('http://hangar.test/admin/api/sources'), { DB: db() });
        expect(res.status).toBe(401);
    });

    it('all inline page scripts compile without HTML entity escaping', async () => {
        await resetDb();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const assertScriptsCompile = (html: string, label: string, minScripts = 1) => {
            const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1] ?? '');
            expect(scripts.length, label).toBeGreaterThanOrEqual(minScripts);
            for (const script of scripts) {
                expect(() => new Function(script), label).not.toThrow();
            }
        };
        const loginRes = await app.fetch(new Request('http://hangar.test/login'), env);
        const loginHtml = await loginRes.text();
        expect(loginHtml).not.toContain('logoutBtn');
        assertScriptsCompile(loginHtml, '/login');
        for (const path of ['/', '/admin', '/admin/sources', '/admin/templates', '/admin/outputs', '/admin/outputs/new', '/admin/pulls']) {
            const headers = path.startsWith('/admin') ? { Cookie: cookie } : {};
            const res = await app.fetch(new Request(`http://hangar.test${path}`, { headers }), env);
            expect(res.status, path).toBe(200);
            assertScriptsCompile(await res.text(), path, path === '/' ? 0 : 1);
        }
        const addRes = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ name: 'Script-Check', kind: 'self', payload: SELF_TEXT, refreshMinutes: 0 }),
        }), env);
        const added = await addRes.json() as { source: { id: number } };
        const detail = await app.fetch(new Request(`http://hangar.test/admin/sources/${added.source.id}`, { headers: { Cookie: cookie } }), env);
        expect(detail.status).toBe(200);
        const detailHtml = await detail.text();
        expect(detailHtml).toContain('opsVisual');
        expect(detailHtml).toContain('/operators/preview');
        assertScriptsCompile(detailHtml, '/admin/sources/:id');
        const templatesRes2 = await app.fetch(new Request('http://hangar.test/admin/api/templates', { headers: { Cookie: cookie } }), env);
        const templates = await templatesRes2.json() as { templates: Array<{ id: number }> };
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ name: 'Edit-Check', format: 'clash', selection: { sources: [added.source.id], mode: 'all' }, policyTemplateId: templates.templates[0]?.id, quotaMode: 'none' }),
        }), env);
        const created = await createdOut.json() as { output: { id: number } };
        const editPage = await app.fetch(new Request(`http://hangar.test/admin/outputs/${created.output.id}/edit`, { headers: { Cookie: cookie } }), env);
        expect(editPage.status).toBe(200);
        const editHtml = await editPage.text();
        expect(editHtml).toContain('编辑出口');
        expect(editHtml).toContain('data-edit-tab');
        expect(editHtml).toContain('diagBox');
        assertScriptsCompile(editHtml, '/admin/outputs/:id/edit');
        const overviewPage = await app.fetch(new Request('http://hangar.test/admin', { headers: { Cookie: cookie } }), env);
        const overviewHtml = await overviewPage.text();
        expect(overviewHtml).toContain('flowbox');
        expect(overviewHtml).toContain('flow-path');
        expect(overviewHtml).toContain('flow-lines');
        const outputsPage = await app.fetch(new Request('http://hangar.test/admin/outputs', { headers: { Cookie: cookie } }), env);
        const outputsHtml = await outputsPage.text();
        expect(outputsHtml).toContain('entity-card');
        expect(outputsHtml).toContain('查看详情');
        expect(outputsHtml).toContain('href="/admin/outputs/');
        const templatesPage = await app.fetch(new Request('http://hangar.test/admin/templates', { headers: { Cookie: cookie } }), env);
        const templatesHtml = await templatesPage.text();
        expect(templatesHtml).toContain('tpl-card');
        expect(templatesHtml).toContain('tplCustomList');
        const loginPageHtml = await (await app.fetch(new Request('http://hangar.test/login'), env)).text();
        expect(loginPageHtml).toContain('auth-split');
    });

    it('login, add self source, create output, pull formats, quota and rotation work end to end', async () => {
        await resetDb();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };

        const addRes = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Test-Edge', kind: 'self', payload: SELF_TEXT, refreshMinutes: 0 }),
        }), env);
        expect(addRes.status).toBe(201);
        const added = await addRes.json() as { source: { id: number }; refresh: { status: string; nodeCount: number } };
        expect(added.refresh).toMatchObject({ status: 'ok', nodeCount: 2 });
        const sourceId = added.source.id;

        const templatesRes = await app.fetch(new Request('http://hangar.test/admin/api/templates', { headers: { Cookie: cookie } }), env);
        const { templates } = await templatesRes.json() as { templates: Array<{ id: number; is_default: number }> };
        const templateId = templates.find(t => Number(t.is_default) === 1)?.id ?? templates[0]?.id;
        expect(templateId).toBeDefined();

        const createOut = async (format: string) => {
            const res = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
                method: 'POST', headers,
                body: JSON.stringify({
                    name: `Test ${format}`, format,
                    selection: { sources: [sourceId], mode: 'all' },
                    policyTemplateId: templateId,
                    quotaMode: 'pulls', quotaPeriod: 'total', quotaLimit: 2,
                }),
            }), env);
            expect(res.status).toBe(201);
            return res.json() as Promise<{ token: string; url: string; output: { id: number; version: number } }>;
        };

        const clashOut = await createOut('clash');
        expect(clashOut.token.startsWith('hgr_')).toBe(true);
        const first = await handleSubPull(db(), clashOut.token, { ua: 'test' });
        expect(first.status).toBe(200);
        expect(first.body).toContain('proxies:');

        const singboxOut = await createOut('singbox');
        const singbox = await handleSubPull(db(), singboxOut.token, {});
        expect(singbox.status).toBe(200);
        expect(JSON.parse(singbox.body)).toHaveProperty('outbounds');

        const surgeOut = await createOut('surge');
        const surge = await handleSubPull(db(), surgeOut.token, {});
        expect(surge.status).toBe(200);
        expect(surge.body).toContain('[Proxy]');
        expect(surge.body).not.toContain('hgr_');

        const v2rayOut = await createOut('v2ray');
        const v2ray = await handleSubPull(db(), v2rayOut.token, {});
        expect(v2ray.status).toBe(200);
        expect(atob(v2ray.body)).toContain('ss://');

        // quota: limit 2 total, third pull blocked before/at consumption
        const second = await handleSubPull(db(), clashOut.token, {});
        expect(second.status).toBe(200);
        const third = await handleSubPull(db(), clashOut.token, {});
        expect(third.status).toBe(403);

        // rotation: old token returns 410 within grace window
        const regenRes = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${clashOut.output.id}/regenerate-token`, {
            method: 'POST', headers, body: JSON.stringify({ version: clashOut.output.version }),
        }), env);
        expect(regenRes.status).toBe(200);
        const rotated = await handleSubPull(db(), clashOut.token, {});
        expect(rotated.status).toBe(410);
    });

    it('quota consumption is atomic under concurrency (no oversell)', async () => {
        await resetDb();
        const database = db();
        const token = randomToken('hgr_');
        const output = await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Race', format: 'clash', selection: { sources: [1], mode: 'all' }, policyTemplateId: await defaultTemplateId(database),
            quotaMode: 'pulls', quotaPeriod: 'total', quotaLimit: 10, quotaLimitBytes: null,
            userinfoMode: 'none', userinfoSourceId: null,
        });
        const results = await Promise.all(Array.from({ length: 20 }, () => tryConsumeQuota(database, Number(output.id), '__total__', 10)));
        expect(results.filter(Boolean)).toHaveLength(10);
    });

    it('sources list never projects payload or nodes columns', async () => {
        await resetDb();
        const database = db();
        const sources = await listSources(database);
        expect(sources).toEqual([]);
    });

    it('re-renders when cache is clean but cache_key is stale after upstream refresh', async () => {
        await resetDb();
        const database = db();
        const token = randomToken('hgr_');
        const template = (await database.prepare('SELECT * FROM policy_templates WHERE is_default = 1').first<{ id: number }>())!;
        const sourceId = Number((await database.prepare(
            `INSERT INTO sources (name, kind, enabled, refresh_minutes, nodes_json, node_count, snapshot_hash, status, created_at, updated_at)
             VALUES ('Test', 'self', 1, 0, ?, 2, 'newhash', 'idle', 1, 1) RETURNING id`
        ).bind(JSON.stringify(await normalizeProxies([
            { tag: 'HK-01', type: 'shadowsocks', server: 'hk.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw' },
            { tag: 'JP-01', type: 'shadowsocks', server: 'jp.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw' },
        ]))).first<{ id: number }>())?.id);
        const output = await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Stale', format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: template.id,
            quotaMode: 'none', quotaPeriod: 'monthly', quotaLimit: null, quotaLimitBytes: null, userinfoMode: 'none', userinfoSourceId: null,
        });
        await database.prepare("UPDATE outputs SET cache_state = 'clean', cache_key = 'stale-key', rendered_cache = 'OLD-CACHE' WHERE id = ?")
            .bind(output.id).run();
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.cachePath).toBe('lazy');
        expect(pulled.body).not.toBe('OLD-CACHE');
        expect(pulled.body).toContain('proxies:');
    });
});

describe('Hangar review regressions', () => {
    it('zero enabled nodes stops cached delivery without charging quota and matches test-pull', async () => {
        await resetDb();
        const database = db();
        const token = randomToken('hgr_');
        const sourceId = await insertSourceRow(database, { name: 'Only', nodes: await makeNodes('HK', 2) });
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], quotaMode: 'pulls', quotaLimit: 5 });
        const outputId = Number(output.id);
        await database.prepare("UPDATE outputs SET cache_state = 'clean', cache_key = 'v1', rendered_cache = 'CACHE-A' WHERE id = ?")
            .bind(outputId).run();
        await database.prepare(
            "INSERT INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'v0', 'CACHE-B', 7, 1)"
        ).bind(outputId).run();
        await database.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').bind(sourceId).run();

        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(503);
        expect(pulled.body).not.toContain('CACHE-');
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(0);

        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const testRes = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}/test-pull`, {
            method: 'POST', headers: { Cookie: cookie },
        }), env);
        expect(testRes.status).toBe(200);
        const diagnosis = await testRes.json() as { status: number; reason: string };
        expect(diagnosis).toMatchObject({ status: 503, reason: 'no_nodes' });
    });

    it('over-limit and missing-template outputs match between derived status, test-pull and delivery', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);

        const bigSourceId = await insertSourceRow(database, { name: 'Big', nodes: await makeNodes('HK', 101) });
        const bigToken = randomToken('hgr_');
        const bigOutput = await createTestOutput(database, bigToken, { sourceIds: [bigSourceId] });
        const bigRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(bigOutput.id).first<Row>();
        expect((await deriveOutputStatus(database, bigRow!)).status).toBe('over_limit');
        const bigPull = await handleSubPull(database, bigToken, {});
        expect(bigPull.status).toBe(503);
        expect(bigPull.body).toContain('exceeds node limit');
        const bigTest = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(bigOutput.id)}/test-pull`, {
            method: 'POST', headers: { Cookie: cookie },
        }), env);
        expect(await bigTest.json()).toMatchObject({ status: 503, reason: 'over_limit' });

        const smallSourceId = await insertSourceRow(database, { name: 'Small', nodes: await makeNodes('JP', 1) });
        const smallToken = randomToken('hgr_');
        const smallOutput = await createTestOutput(database, smallToken, { sourceIds: [smallSourceId] });
        await database.prepare('UPDATE outputs SET policy_template_id = NULL WHERE id = ?').bind(smallOutput.id).run();
        const smallRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(smallOutput.id).first<Row>();
        expect((await deriveOutputStatus(database, smallRow!)).status).toBe('misconfigured');
        const smallPull = await handleSubPull(database, smallToken, {});
        expect(smallPull.status).toBe(503);
        expect(smallPull.body).toContain('misconfigured');
        const smallTest = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(smallOutput.id)}/test-pull`, {
            method: 'POST', headers: { Cookie: cookie },
        }), env);
        expect(await smallTest.json()).toMatchObject({ status: 503, reason: 'missing_policy_template' });
        const smallPreview = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(smallOutput.id)}/preview`, {
            method: 'POST', headers: { Cookie: cookie },
        }), env);
        expect(smallPreview.status).toBe(503);
        expect(await smallPreview.json()).toMatchObject({ status: 503, reason: 'missing_policy_template', detail: '策略模板缺失' });
    });

    it('pinned userinfo requires a selected enabled airport and the wizard does not auto-bind one', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const selfId = await insertSourceRow(database, { name: 'Self', kind: 'self', nodes: await makeNodes('HK', 1) });
        const airportId = await insertSourceRow(database, { name: 'Airport', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const disabledAirportId = await insertSourceRow(database, { name: 'Disabled Airport', kind: 'airport', enabled: 0, nodes: await makeNodes('US', 1) });
        const templateId = await defaultTemplateId(database);
        const postOutput = (body: Record<string, unknown>) => app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                name: 'Bound output', format: 'clash', policyTemplateId: templateId, quotaMode: 'none',
                ...body,
            }),
        }), env);

        const notSelected = await postOutput({
            selection: { sources: [selfId], mode: 'all' },
            userinfoMode: 'pinned', userinfoSourceId: airportId,
        });
        expect(notSelected.status).toBe(400);
        const disabled = await postOutput({
            selection: { sources: [selfId, disabledAirportId], mode: 'all' },
            userinfoMode: 'pinned', userinfoSourceId: disabledAirportId,
        });
        expect(disabled.status).toBe(400);
        const missing = await postOutput({
            selection: { sources: [airportId], mode: 'all' },
            userinfoMode: 'pinned',
        });
        expect(missing.status).toBe(400);

        const selfOnly = await postOutput({ selection: { sources: [selfId], mode: 'all' }, userinfoMode: 'none' });
        expect(selfOnly.status).toBe(201);
        const created = await selfOnly.json() as { output: { id: number; version: number } };
        const editBadBinding = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                version: created.output.version,
                selection: { sources: [selfId], mode: 'all' },
                userinfoMode: 'pinned', userinfoSourceId: airportId,
            }),
        }), env);
        expect(editBadBinding.status).toBe(400);

        const valid = await postOutput({
            selection: { sources: [selfId, airportId], mode: 'all' },
            userinfoMode: 'pinned', userinfoSourceId: airportId,
        });
        expect(valid.status).toBe(201);

        const newPage = await app.fetch(new Request('http://hangar.test/admin/outputs/new', { headers: { Cookie: cookie } }), env);
        const html = await newPage.text();
        expect(html).not.toContain('firstAirport');
        expect(html).toContain('airportEnabledIds');
        expect(html).toContain('if(!linkSaved&&');
        expect(html).toContain('prevChecked');
    });

    it('editing selection requires a source and only preserves pre-existing stale pins', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = await makeNodes('HK', 2);
        const sourceId = await insertSourceRow(database, { name: 'Pins', nodes });
        const stalePin = nodes[0]!.nodeKey;
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], mode: 'pins', pins: [stalePin] });
        await database.prepare('UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = ? WHERE id = ?')
            .bind(JSON.stringify([nodes[1]]), 'after-drop', sourceId).run();
        const put = (selection: Record<string, unknown>) => app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ version: Number(output.version), selection }),
        }), env);

        expect((await put({ sources: [], mode: 'pins', pins: [stalePin] })).status).toBe(400);
        expect((await put({ sources: [sourceId], mode: 'pins', pins: ['brand-new-pin'] })).status).toBe(400);
        expect((await put({ sources: [sourceId], mode: 'pins', pins: [stalePin, 'brand-new-pin'] })).status).toBe(400);
        expect((await put({ sources: [sourceId], mode: 'pins', pins: [stalePin] })).status).toBe(200);
    });

    it('template default switches are atomic under concurrency and failed CAS writes are inert', async () => {
        await resetDb();
        const database = db();
        const initial = await database.prepare('SELECT * FROM policy_templates ORDER BY id ASC').all<Row>();
        const firstDefault = initial.results.find(row => Number(row.is_default) === 1)!;
        const other = initial.results.find(row => Number(row.is_default) !== 1)!;

        const failed = await updateTemplate(database, Number(other.id), { name: 'No-op', is_default: true }, 999);
        expect(failed).toBeNull();
        let defaults = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1').all<{ id: number }>();
        expect(defaults.results.map(row => Number(row.id))).toEqual([Number(firstDefault.id)]);

        const [createdA, createdB] = await Promise.all([
            createTemplate(database, { name: 'Concurrent A', is_default: true }),
            createTemplate(database, { name: 'Concurrent B', is_default: true }),
        ]);
        defaults = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1').all<{ id: number }>();
        expect(defaults.results).toHaveLength(1);

        const rows = await database.prepare('SELECT * FROM policy_templates WHERE id IN (?, ?)').bind(createdA.id, createdB.id).all<Row>();
        const rowA = rows.results.find(row => Number(row.id) === Number(createdA.id))!;
        const rowB = rows.results.find(row => Number(row.id) === Number(createdB.id))!;
        const [updatedA, updatedB] = await Promise.all([
            updateTemplate(database, Number(rowA.id), { name: 'Concurrent A', is_default: true }, Number(rowA.version)),
            updateTemplate(database, Number(rowB.id), { name: 'Concurrent B', is_default: true }, Number(rowB.version)),
        ]);
        expect([updatedA, updatedB].filter(Boolean)).toHaveLength(1);
        defaults = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1').all<{ id: number }>();
        expect(defaults.results).toHaveLength(1);
        const winnerId = Number(defaults.results[0]?.id);
        const loserId = winnerId === Number(rowA.id) ? Number(rowB.id) : Number(rowA.id);
        const loser = await database.prepare('SELECT version FROM policy_templates WHERE id = ?').bind(loserId).first<{ version: number }>();
        expect(Number(loser?.version)).toBeGreaterThan(Number(loserId === Number(rowA.id) ? rowA.version : rowB.version));
    });

    it('render claims and previous-cache rotation are fenced by config version and render sequence', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Cache', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId] });
        const outputId = Number(output.id);
        await database.prepare(
            "UPDATE outputs SET cache_state = 'dirty', cache_key = 'current-key', rendered_cache = 'CURRENT', cache_rendered_at = 123 WHERE id = ?"
        ).bind(outputId).run();
        await database.prepare(
            "INSERT INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'old-key', 'ANCIENT', 7, 1)"
        ).bind(outputId).run();

        const now = Math.floor(Date.now() / 1000);
        expect(await claimRenderAndRotatePrev(database, outputId, 2, 0, now, 'new-key')).toBeNull();
        expect(await claimRenderAndRotatePrev(database, outputId, 1, 9, now, 'new-key')).toBeNull();
        expect(String((await getPrevCache(database, outputId))?.rendered_cache)).toBe('ANCIENT');

        expect(await claimRenderAndRotatePrev(database, outputId, 1, 0, now, 'new-key')).toEqual({ renderSeq: 1, renderFailures: 0 });
        expect(String((await getPrevCache(database, outputId))?.rendered_cache)).toBe('CURRENT');
        expect(await updateOutputRenderCas(database, outputId, { cache_state: 'clean' }, 1, 2)).toBe(false);
        expect(await updateOutputRenderCas(database, outputId, { cache_state: 'clean', render_seq: 0 }, 1, 1)).toBe(true);
    });

    it('CAS conflicts do not deliver stale config and retry against the current selection', async () => {
        await resetDb();
        const database = db();
        const hkSourceId = await insertSourceRow(database, { name: 'HK', nodes: await makeNodes('HK', 1) });
        const jpSourceId = await insertSourceRow(database, { name: 'JP', nodes: await makeNodes('JP', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [hkSourceId] });
        const outputId = Number(output.id);
        await database.prepare("UPDATE outputs SET cache_state = 'clean', cache_key = 'old-key', rendered_cache = 'OLD-CACHE' WHERE id = ?")
            .bind(outputId).run();

        const racingDb = interceptFirst(database, 'UPDATE outputs SET rendered_cache = ?', async () => {
            await database.prepare('UPDATE outputs SET selection_json = ?, version = version + 1, cache_state = ? WHERE id = ?')
                .bind(JSON.stringify({ sources: [jpSourceId], mode: 'all' }), 'dirty', outputId).run();
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
        expect(pulled.body).not.toContain('HK-001');
        expect(pulled.body).not.toContain('OLD-CACHE');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.version)).toBe(2);
        expect(Number(row?.render_seq)).toBe(2);
    });

    it('a template invalidation during render makes the commit retry with the fresh template', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Template race', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], policyTemplateId: templateId });
        const outputId = Number(output.id);
        const racingDb = interceptFirst(database, 'UPDATE outputs SET rendered_cache = ?', async () => {
            await database.prepare('UPDATE policy_templates SET custom_rules_json = ? WHERE id = ?')
                .bind(JSON.stringify([{ name: 'FreshRule', domain_suffix: ['fresh.example'] }]), templateId).run();
            await database.prepare("UPDATE outputs SET cache_state = 'dirty' WHERE id = ?").bind(outputId).run();
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('FreshRule');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(2);
        expect(String(row?.cache_state)).toBe('clean');
    });

    it('successful renders reset render_seq and failures serve the current last-good cache with first-step backoff', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Backoff', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], policyTemplateId: templateId });
        const outputId = Number(output.id);
        await database.prepare("UPDATE outputs SET cache_state = 'dirty', render_seq = 5 WHERE id = ?").bind(outputId).run();
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        let row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(6);

        await database.prepare(
            "UPDATE outputs SET cache_state = 'dirty', cache_key = 'stale-key', rendered_cache = 'CURRENT-GOOD', render_seq = 0 WHERE id = ?"
        ).bind(outputId).run();
        await database.prepare(
            "INSERT OR REPLACE INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'older', 'OLDER-PREV', 10, 1)"
        ).bind(outputId).run();
        await database.prepare("UPDATE policy_templates SET custom_rules_json = 'not-json' WHERE id = ?").bind(templateId).run();
        const failed = await handleSubPull(database, token, {});
        expect(failed.status).toBe(200);
        expect(failed.body).toBe('CURRENT-GOOD');
        expect(failed.cachePath).toBe('prev');
        row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(1);
        expect(String(row?.cache_state)).toBe('dirty');
        const backoffDelta = Number(row?.render_backoff_until) - Math.floor(Date.now() / 1000);
        expect(backoffDelta).toBeGreaterThan(0);
        expect(backoffDelta).toBeLessThanOrEqual(35);
    });

    it('source rename preserves schedule unless refresh interval changes; pending ops stay locked; manual sources are outside the schedule bar', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const future = Math.floor(Date.now() / 1000) + 10000;
        const sourceId = await insertSourceRow(database, {
            name: 'Rename me', refreshMinutes: 60, nextDueAt: future, lastFetchAt: future,
        });
        const rename = async (body: Record<string, unknown>) => app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify(body),
        }), env);
        expect((await rename({ version: 1, name: 'Renamed', refreshMinutes: 60, enabled: true })).status).toBe(200);
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.next_due_at)).toBe(future);
        expect(Number(row?.version)).toBe(2);
        expect((await rename({ version: Number(row?.version), refreshMinutes: 120 })).status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.next_due_at)).toBeGreaterThan(Math.floor(Date.now() / 1000) + 7100);

        const pendingId = await insertSourceRow(database, { name: 'Pending', status: 'pending_review', nodes: await makeNodes('JP', 1) });
        const pendingPage = await app.fetch(new Request(`http://hangar.test/admin/sources/${pendingId}`, { headers: { Cookie: cookie } }), env);
        const pendingHtml = await pendingPage.text();
        expect(pendingHtml).toMatch(/<textarea[^>]*id="opsJson"[^>]*disabled/);
        expect(pendingHtml).toMatch(/<button[^>]*class="btn small ghost preset-op"[^>]*disabled/);
        const blockedOps = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${pendingId}/operators`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ operators: [], expectedOpsVersion: 1 }),
        }), env);
        expect(blockedOps.status).toBe(409);

        const autoAt = shanghaiDateOffsetHour(0, 5);
        const manualAt = shanghaiDateOffsetHour(0, 7);
        const disabledAt = shanghaiDateOffsetHour(0, 8);
        const yesterdayAt = shanghaiDateOffsetHour(-1, 9);
        await insertSourceRow(database, { name: 'Auto schedule', refreshMinutes: 60, nextDueAt: autoAt, lastFetchAt: autoAt });
        await insertSourceRow(database, { name: 'Manual schedule', refreshMinutes: 0, nextDueAt: manualAt, lastFetchAt: manualAt });
        await insertSourceRow(database, { name: 'Disabled schedule', enabled: 0, refreshMinutes: 60, nextDueAt: disabledAt, lastFetchAt: disabledAt });
        await insertSourceRow(database, { name: 'Yesterday schedule', refreshMinutes: 60, nextDueAt: yesterdayAt, lastFetchAt: yesterdayAt });
        const sourcesPage = await app.fetch(new Request('http://hangar.test/admin/sources', { headers: { Cookie: cookie } }), env);
        const sourcesHtml = await sourcesPage.text();
        expect(sourcesHtml).toContain('自动刷新预算预计');
        expect(sourcesHtml).toContain('288 次');
        expect(sourcesHtml).not.toContain('24 次');
        expect(sourcesHtml).not.toContain('#2A3137');
    });

    it('template preview uses the submitted draft instead of the stored template', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Preview', nodes: await makeNodes('HK', 2) });
        const templateId = await defaultTemplateId(database);
        const res = await app.fetch(new Request('http://hangar.test/admin/api/templates/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                templateId,
                sourceIds: [sourceId],
                customRules: [{ name: 'DraftRule', domain_suffix: ['example.com'] }],
            }),
        }), env);
        expect(res.status).toBe(200);
        const preview = await res.json() as { groups: Array<{ name: string }> };
        expect(preview.groups.some(group => group.name.includes('DraftRule'))).toBe(true);
    });

    it('emits custom subscription name headers, defaults Bilibili to DIRECT, and classifies preview groups', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = [...await makeNodes('HK', 1), ...await makeNodes('JP', 1)];
        const sourceId = await insertSourceRow(database, { name: 'Header test', nodes });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            format: 'clash', sourceIds: [sourceId], policyTemplateId: templateId,
        });
        await database.prepare('UPDATE outputs SET name = ? WHERE id = ?').bind('自建优选', Number(output.id)).run();
        const pull = await app.fetch(new Request(`http://hangar.test/sub/${token}`), env);
        expect(pull.status).toBe(200);
        expect(pull.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent('自建优选')}.yaml`);
        expect(pull.headers.get('profile-title')).toBe(`base64:${btoa(String.fromCharCode(...new TextEncoder().encode('自建优选')))}`);

        const previewRes = await app.fetch(new Request('http://hangar.test/admin/api/templates/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                base_preset: 'comprehensive', group_by_country: true, auto_select: true, sourceIds: [sourceId],
            }),
        }), env);
        expect(previewRes.status).toBe(200);
        const preview = await previewRes.json() as {
            groups: Array<{ name: string; kind?: string; defaultMember?: string | null; isFallback?: boolean }>;
        };
        const bilibili = preview.groups.find(g => g.name.includes('哔哩哔哩'));
        expect(bilibili?.kind).toBe('policy');
        expect(bilibili?.defaultMember).toBe('DIRECT');
        expect(preview.groups.find(g => g.name.includes('自动选择'))?.kind).toBe('node');
        expect(preview.groups.find(g => g.name.includes('手动切换'))?.kind).toBe('node');
        expect(preview.groups.find(g => g.isFallback)?.name).toContain('漏网之鱼');
        const tplHtml = await (await app.fetch(new Request('http://hangar.test/admin/templates', { headers: { Cookie: cookie } }), env)).text();
        expect(tplHtml).toContain('固定兜底');
        expect(tplHtml).toContain('previewKindSeg');
    });

    it('runs scheduled pull cleanup at most once per day and respects batchLimit', async () => {
        await resetDb();
        const database = db();
        await database.prepare("DELETE FROM app_settings WHERE key = 'last_cleanup_at'").run();
        const cryptoBox = new CryptoBox(String(TEST_ENV.ENCRYPTION_KEY));
        const now = Math.floor(Date.now() / 1000);
        await database.prepare(
            `INSERT INTO pulls (output_id, ts, status, cache_path, bytes) VALUES (1, ?, 'ok', 'hit', 100)`
        ).bind(now - 91 * 24 * 3600).run();

        const first = await runScheduledRefresh(database, cryptoBox);
        expect(first.cleaned).toBe(1);

        // Insert another expired pull row; second immediate tick must skip cleanup.
        await database.prepare(
            `INSERT INTO pulls (output_id, ts, status, cache_path, bytes) VALUES (1, ?, 'ok', 'hit', 100)`
        ).bind(now - 91 * 24 * 3600).run();
        const second = await runScheduledRefresh(database, cryptoBox, { batchLimit: 3 });
        expect(second.cleaned).toBe(0);
    });
});

describe('Hangar third review regressions', () => {
    it('validates pull quota as a positive integer on create/edit and fails closed for legacy invalid limits', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Quota source', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const postOutput = (quotaLimit: unknown) => app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Quota validation', format: 'clash',
                selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: templateId,
                quotaMode: 'pulls', quotaLimit,
            }),
        }), env);

        for (const invalid of [0.5, 0, -1, 1.5, 'abc', true]) {
            expect((await postOutput(invalid)).status, `create ${String(invalid)}`).toBe(400);
        }
        const createdRes = await postOutput(2);
        expect(createdRes.status).toBe(201);
        const created = await createdRes.json() as { token: string; output: { id: number; version: number } };
        const outputId = Number(created.output.id);
        const putOutput = (body: Record<string, unknown>) => app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, {
            method: 'PUT', headers, body: JSON.stringify(body),
        }), env);

        for (const invalid of [0.5, 0, -2, 2.2, null]) {
            expect((await putOutput({ version: 1, quotaMode: 'pulls', quotaLimit: invalid })).status, `edit ${String(invalid)}`).toBe(400);
            const row = await database.prepare('SELECT version, quota_limit FROM outputs WHERE id = ?').bind(outputId).first<Row>();
            expect(Number(row?.version)).toBe(1);
            expect(Number(row?.quota_limit)).toBe(2);
        }

        await database.prepare("UPDATE outputs SET quota_limit = 0.5 WHERE id = ?").bind(outputId).run();
        const legacyRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        const diagnosis = await deriveOutputStatus(database, legacyRow!);
        expect(diagnosis).toMatchObject({ status: 'misconfigured', reason: 'invalid_quota_limit', httpStatus: 503 });
        const testRes = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}/test-pull`, {
            method: 'POST', headers,
        }), env);
        expect(await testRes.json()).toMatchObject({ status: 503, reason: 'invalid_quota_limit' });
        const blockedPull = await handleSubPull(database, created.token, {});
        expect(blockedPull.status).toBe(503);
        const usageBefore = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usageBefore?.n ?? 0)).toBe(0);

        const repaired = await putOutput({ version: 1, quotaMode: 'pulls', quotaLimit: 1 });
        expect(repaired.status).toBe(200);
        const pulled = await handleSubPull(database, created.token, {});
        expect(pulled.status).toBe(200);
        const usageAfter = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usageAfter?.n ?? 0)).toBe(1);

        const airportId = await insertSourceRow(database, { name: 'Airport quota', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const invalidUpstreamCreate = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Upstream invalid', format: 'clash', selection: { sources: [airportId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'upstream', quotaLimitBytes: 0.5,
                userinfoMode: 'pinned', userinfoSourceId: airportId,
            }),
        }), env);
        expect(invalidUpstreamCreate.status).toBe(400);
        const legacyUpstreamToken = randomToken('hgr_');
        const legacyUpstream = await createTestOutput(database, legacyUpstreamToken, {
            sourceIds: [airportId], quotaMode: 'upstream', quotaLimitBytes: 0.5,
            userinfoMode: 'pinned', userinfoSourceId: airportId,
        });
        const legacyUpstreamRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(legacyUpstream.id).first<Row>();
        expect(await deriveOutputStatus(database, legacyUpstreamRow!)).toMatchObject({
            status: 'misconfigured', reason: 'invalid_quota_limit_bytes', httpStatus: 503,
        });
        expect((await handleSubPull(database, legacyUpstreamToken, {})).status).toBe(503);
    });

    it('rejects keeping old-source pins after actively switching sources', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceA = await insertSourceRow(database, { name: 'Source A', nodes: await makeNodes('HK', 1) });
        const sourceB = await insertSourceRow(database, { name: 'Source B', nodes: await makeNodes('JP', 1) });
        const nodeA = (await database.prepare('SELECT nodes_json FROM sources WHERE id = ?').bind(sourceA).first<{ nodes_json: string }>())!;
        const nodeB = (await database.prepare('SELECT nodes_json FROM sources WHERE id = ?').bind(sourceB).first<{ nodes_json: string }>())!;
        const pinA = (JSON.parse(nodeA.nodes_json) as NormalizedNode[])[0]!.nodeKey;
        const pinB = (JSON.parse(nodeB.nodes_json) as NormalizedNode[])[0]!.nodeKey;
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceA], mode: 'pins', pins: [pinA] });
        const putSelection = (selection: Record<string, unknown>) => app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ version: Number(output.version), selection }),
        }), env);

        const switchedWithOldPin = await putSelection({ sources: [sourceB], mode: 'pins', pins: [pinA] });
        expect(switchedWithOldPin.status).toBe(400);
        const unchanged = await database.prepare('SELECT selection_json FROM outputs WHERE id = ?').bind(output.id).first<{ selection_json: string }>();
        expect(JSON.parse(String(unchanged?.selection_json ?? '{}')).sources).toEqual([sourceA]);
        const validSwitch = await putSelection({ sources: [sourceB], mode: 'pins', pins: [pinB] });
        expect(validSwitch.status).toBe(200);
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
    });

    it('keeps render_seq monotonic and tracks consecutive failures separately', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Seq source', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId] });
        const outputId = Number(output.id);
        const now = Math.floor(Date.now() / 1000);

        const first = await claimRenderAndRotatePrev(database, outputId, 1, 0, now, 'key-1');
        expect(first).toEqual({ renderSeq: 1, renderFailures: 0 });
        expect(await updateOutputRenderCas(database, outputId, {
            cache_state: 'dirty', render_failures: 1, render_started_at: null, render_backoff_until: now + 30,
        }, 1, 1)).toBe(true);
        const second = await claimRenderAndRotatePrev(database, outputId, 1, 1, now + 31, 'key-2');
        expect(second).toEqual({ renderSeq: 2, renderFailures: 1 });
        expect(await updateOutputRenderCas(database, outputId, {
            cache_state: 'clean', cache_key: 'key-2', rendered_cache: 'V2',
            render_failures: 0, render_started_at: null, render_backoff_until: null,
        }, 2, 1)).toBe(true);
        let row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(2);
        expect(Number(row?.render_failures)).toBe(0);

        await database.prepare("UPDATE outputs SET cache_state = 'dirty', cache_key = 'stale' WHERE id = ?").bind(outputId).run();
        const third = await claimRenderAndRotatePrev(database, outputId, 1, 2, now + 32, 'key-3');
        expect(third).toEqual({ renderSeq: 3, renderFailures: 0 });
        expect(await updateOutputRenderCas(database, outputId, { cache_state: 'clean' }, 1, 1)).toBe(false);
        expect(await updateOutputRenderCas(database, outputId, { cache_state: 'clean' }, 2, 1)).toBe(false);
        expect(await updateOutputRenderCas(database, outputId, { cache_state: 'clean', cache_key: 'key-3' }, 3, 1)).toBe(true);
        row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(3);
    });

    it('reports backoff with no cache consistently in test-pull and real delivery, then retries after backoff', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Backoff source', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceId], policyTemplateId: templateId, quotaMode: 'pulls', quotaLimit: 3,
        });
        const outputId = Number(output.id);
        await database.prepare("UPDATE policy_templates SET custom_rules_json = 'not-json' WHERE id = ?").bind(templateId).run();

        const first = await handleSubPull(database, token, {});
        expect(first.status).toBe(503);
        let row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(String(row?.cache_state)).toBe('dirty');
        expect(Number(row?.render_seq)).toBe(1);
        expect(Number(row?.render_failures)).toBe(1);
        expect(Number(row?.render_backoff_until)).toBeGreaterThan(Math.floor(Date.now() / 1000));
        expect(row?.rendered_cache).toBeNull();

        const diagnosis = await deriveOutputStatus(database, row!);
        expect(diagnosis).toMatchObject({ status: 'unavailable', reason: 'render_backoff', httpStatus: 503 });
        const testRes = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}/test-pull`, {
            method: 'POST', headers: { Cookie: cookie },
        }), env);
        expect(await testRes.json()).toMatchObject({ status: 503, reason: 'render_backoff' });
        const second = await handleSubPull(database, token, {});
        expect(second.status).toBe(503);
        row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(1);
        expect(Number(row?.render_failures)).toBe(1);
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(0);

        await database.prepare('UPDATE outputs SET render_backoff_until = 0 WHERE id = ?').bind(outputId).run();
        await database.prepare("UPDATE policy_templates SET custom_rules_json = '[]' WHERE id = ?").bind(templateId).run();
        const recovered = await handleSubPull(database, token, {});
        expect(recovered.status).toBe(200);
        row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.render_seq)).toBe(2);
        expect(Number(row?.render_failures)).toBe(0);
    });

    it('bumps the demoted default template version so an old page cannot reclaim default', async () => {
        await resetDb();
        const database = db();
        const initial = await database.prepare('SELECT * FROM policy_templates ORDER BY id ASC').all<Row>();
        const firstDefault = initial.results.find(row => Number(row.is_default) === 1)!;
        const other = initial.results.find(row => Number(row.is_default) !== 1)!;
        const bystander = await createTemplate(database, { name: 'Bystander', is_default: false });
        const switched = await updateTemplate(database, Number(other.id), {
            name: String(other.name), is_default: true, base_preset: String(other.base_preset),
            group_by_country: Number(other.group_by_country) === 1, auto_select: Number(other.auto_select) === 1,
            custom_rules_json: String(other.custom_rules_json),
        }, Number(other.version));
        expect(switched).not.toBeNull();
        const demoted = await database.prepare('SELECT * FROM policy_templates WHERE id = ?').bind(firstDefault.id).first<Row>();
        expect(Number(demoted?.is_default)).toBe(0);
        expect(Number(demoted?.version)).toBe(Number(firstDefault.version) + 1);
        const bystanderAfterSwitch = await database.prepare('SELECT version FROM policy_templates WHERE id = ?').bind(bystander.id).first<{ version: number }>();
        expect(Number(bystanderAfterSwitch?.version)).toBe(Number(bystander.version));
        const stale = await updateTemplate(database, Number(firstDefault.id), {
            name: String(firstDefault.name), is_default: true, base_preset: String(firstDefault.base_preset),
            group_by_country: Number(firstDefault.group_by_country) === 1, auto_select: Number(firstDefault.auto_select) === 1,
            custom_rules_json: String(firstDefault.custom_rules_json),
        }, Number(firstDefault.version));
        expect(stale).toBeNull();
        const defaults = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1').all<{ id: number }>();
        expect(defaults.results.map(row => Number(row.id))).toEqual([Number(other.id)]);
        const currentDefault = await database.prepare('SELECT version FROM policy_templates WHERE id = ?').bind(other.id).first<{ version: number }>();
        const created = await createTemplate(database, { name: 'New default', is_default: true });
        const demotedCurrent = await database.prepare('SELECT is_default, version FROM policy_templates WHERE id = ?').bind(other.id).first<Row>();
        expect(Number(demotedCurrent?.is_default)).toBe(0);
        expect(Number(demotedCurrent?.version)).toBe(Number(currentDefault?.version) + 1);
        expect(Number(created.is_default)).toBe(1);
        const bystanderAfterCreate = await database.prepare('SELECT version FROM policy_templates WHERE id = ?').bind(bystander.id).first<{ version: number }>();
        expect(Number(bystanderAfterCreate?.version)).toBe(Number(bystander.version));
    });

    it('alerts admins and records pulls when upstream soft-limit data is abnormal but fails open', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'AirportSoft', kind: 'airport', nodes: await makeNodes('HK', 1) });
        const now = Math.floor(Date.now() / 1000);
        await database.prepare('UPDATE sources SET traffic_json = ?, traffic_at = ?, traffic_stale_at = ? WHERE id = ?')
            .bind(JSON.stringify({ upload: 10, download: 20, total: 100 }), now, now, sourceId).run();
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceId], quotaMode: 'upstream', quotaLimitBytes: 100,
            userinfoMode: 'pinned', userinfoSourceId: sourceId,
        });
        const outputId = Number(output.id);

        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        const pull = await database.prepare('SELECT * FROM pulls WHERE output_id = ? ORDER BY id DESC LIMIT 1').bind(outputId).first<Row>();
        expect(String(pull?.status)).toBe('ok');
        expect(String(pull?.internal_reason)).toContain('soft_limit_fail_open:traffic_stale');
        expect(String(pull?.internal_reason)).toContain('AirportSoft');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        const diagnosis = await deriveOutputStatus(database, row!);
        expect(diagnosis.alerts.join(' ')).toContain('上游软限未生效');
        const overviewRes = await app.fetch(new Request('http://hangar.test/admin/api/overview', { headers: { Cookie: cookie } }), env);
        expect(await overviewRes.json()).toMatchObject({ outputAlerts: 1 });
        const adminRes = await app.fetch(new Request('http://hangar.test/admin', { headers: { Cookie: cookie } }), env);
        expect(await adminRes.text()).toContain('软限告警');
        const outputsRes = await app.fetch(new Request('http://hangar.test/admin/outputs', { headers: { Cookie: cookie } }), env);
        expect(await outputsRes.text()).toContain('告警');

        await database.prepare('UPDATE sources SET traffic_stale_at = NULL, traffic_json = ? WHERE id = ?')
            .bind(JSON.stringify({ upload: 100, download: 0, total: 200 }), sourceId).run();
        const blocked = await handleSubPull(database, token, {});
        expect(blocked.status).toBe(403);
        expect(blocked.body).not.toContain('AirportSoft');
        const blockedPull = await database.prepare('SELECT * FROM pulls WHERE output_id = ? ORDER BY id DESC LIMIT 1').bind(outputId).first<Row>();
        expect(String(blockedPull?.status)).toBe('blocked');
        expect(String(blockedPull?.internal_reason)).toContain('AirportSoft');
    });

    it('uses version CAS for token rotation and blocks stale rotations', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Rotate source', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId] });
        const outputId = Number(output.id);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const rotate = (version: number) => app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}/regenerate-token`, {
            method: 'POST', headers, body: JSON.stringify({ version }),
        }), env);

        const rotated = await Promise.all([rotate(1), rotate(1)]);
        const codes = rotated.map(res => res.status).sort((a, b) => a - b);
        expect(codes).toEqual([200, 409]);
        expect((await handleSubPull(database, token, {})).status).toBe(410);
        const edited = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, name: 'Rotated output' }),
        }), env);
        expect(edited.status).toBe(200);
        expect((await rotate(2)).status).toBe(409);
        expect((await rotate(3)).status).toBe(200);
    });

    it('fences final quota consumption against a concurrent config change and retries with fresh config', async () => {
        await resetDb();
        const database = db();
        const hkSourceId = await insertSourceRow(database, { name: 'Race HK', nodes: await makeNodes('HK', 1) });
        const jpSourceId = await insertSourceRow(database, { name: 'Race JP', nodes: await makeNodes('JP', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [hkSourceId], quotaMode: 'pulls', quotaLimit: 5,
        });
        const outputId = Number(output.id);
        const racingDb = interceptFirst(database, 'INSERT INTO output_quota_usage', async () => {
            await database.prepare('UPDATE outputs SET selection_json = ?, version = version + 1, quota_limit = 1, cache_state = ?, cache_key = NULL WHERE id = ?')
                .bind(JSON.stringify({ sources: [jpSourceId], mode: 'all' }), 'dirty', outputId).run();
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
        expect(pulled.body).not.toContain('HK-001');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.version)).toBe(2);
        expect(Number(row?.quota_limit)).toBe(1);
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(1);
    });

    it('fences non-quota delivery against a concurrent config change at the final touch', async () => {
        await resetDb();
        const database = db();
        const hkSourceId = await insertSourceRow(database, { name: 'Touch HK', nodes: await makeNodes('HK', 1) });
        const jpSourceId = await insertSourceRow(database, { name: 'Touch JP', nodes: await makeNodes('JP', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [hkSourceId] });
        const outputId = Number(output.id);
        const racingDb = interceptFirst(database, 'UPDATE outputs SET last_pull_at = ?', async () => {
            await database.prepare('UPDATE outputs SET selection_json = ?, version = version + 1, cache_state = ?, cache_key = NULL WHERE id = ?')
                .bind(JSON.stringify({ sources: [jpSourceId], mode: 'all' }), 'dirty', outputId).run();
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
        expect(pulled.body).not.toContain('HK-001');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.version)).toBe(2);
        expect(Number(row?.render_seq)).toBe(2);
    });

    it('rejects an old token when rotation occurs before final quota consumption', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Rotate race', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceId], quotaMode: 'pulls', quotaLimit: 5,
        });
        const outputId = Number(output.id);
        const racingDb = interceptFirst(database, 'INSERT INTO output_quota_usage', async () => {
            await database.prepare(
                `UPDATE outputs SET prev_token_hash = token_hash, prev_token_expires_at = ?, token_hash = ?, token_hint = 'zzzz',
                   version = version + 1 WHERE id = ?`
            ).bind(Math.floor(Date.now() / 1000) + 3600, 'rotated-token-hash', outputId).run();
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(410);
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(outputId).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(0);
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(row?.version)).toBe(2);
    });
});

describe('Hangar fourth review regressions', () => {
    it('clears removed-source caches so render backoff cannot serve the old A+B config', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceA = await insertSourceRow(database, { name: 'Source A', nodes: await makeNodes('HK', 1) });
        const sourceB = await insertSourceRow(database, { name: 'Source B', nodes: await makeNodes('JP', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceA, sourceB], policyTemplateId: templateId, quotaMode: 'pulls', quotaLimit: 5,
        });
        const first = await handleSubPull(database, token, {});
        expect(first.status).toBe(200);
        expect(first.body).toContain('HK-001');
        expect(first.body).toContain('JP-001');
        const usageAfterFirst = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(output.id).first<{ n: number }>();
        await database.prepare(
            "INSERT OR REPLACE INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'old', 'OLD-A-B', 7, 1)"
        ).bind(output.id).run();
        await database.prepare("UPDATE policy_templates SET custom_rules_json = 'not-json' WHERE id = ?").bind(templateId).run();

        const disabled = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        expect(disabled.status).toBe(200);
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(row?.version)).toBe(2);
        expect(row?.rendered_cache).toBeNull();
        expect(row?.cache_key).toBeNull();
        expect(await getPrevCache(database, Number(output.id))).toBeNull();

        const second = await handleSubPull(database, token, {});
        expect(second.status).toBe(503);
        expect(second.body).not.toContain('HK-001');
        expect(second.body).not.toContain('JP-001');
        const third = await handleSubPull(database, token, {});
        expect(third.status).toBe(503);
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(output.id).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(Number(usageAfterFirst?.n ?? 0));
    });

    it('rechecks source changes before the render claim and retries with current sources', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceA = await insertSourceRow(database, { name: 'Race A', nodes: await makeNodes('HK', 1) });
        const sourceB = await insertSourceRow(database, { name: 'Race B', nodes: await makeNodes('JP', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceA, sourceB] });
        const racingDb = interceptBatch(database, async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({ version: 1, enabled: false }),
            }), env);
            expect(res.status).toBe(200);
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
        expect(pulled.body).not.toContain('HK-001');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(row?.version)).toBe(2);
    });

    it('rechecks template changes before the render claim and retries with the new policy', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Template race', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], policyTemplateId: templateId });
        const racingDb = interceptBatch(database, async () => {
            const template = await database.prepare('SELECT * FROM policy_templates WHERE id = ?').bind(templateId).first<Row>();
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/templates/${templateId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({
                    name: String(template?.name ?? 'Template'), desc: null,
                    is_default: Number(template?.is_default ?? 1) === 1,
                    base_preset: String(template?.base_preset ?? 'balanced'),
                    group_by_country: Number(template?.group_by_country ?? 1) === 1,
                    auto_select: Number(template?.auto_select ?? 1) === 1,
                    custom_rules_json: JSON.stringify([{ name: 'FreshRule', domain_suffix: ['fresh.example'] }]),
                    version: Number(template?.version ?? 1),
                }),
            }), env);
            expect(res.status).toBe(200);
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('FreshRule');
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(row?.version)).toBe(2);
    });

    it('fences final quota consumption when a source is disabled during render', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceA = await insertSourceRow(database, { name: 'Final A', nodes: await makeNodes('HK', 1) });
        const sourceB = await insertSourceRow(database, { name: 'Final B', nodes: await makeNodes('JP', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceA, sourceB], quotaMode: 'pulls', quotaLimit: 5,
        });
        const racingDb = interceptFirst(database, 'INSERT INTO output_quota_usage', async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({ version: 1, enabled: false }),
            }), env);
            expect(res.status).toBe(200);
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('JP-001');
        expect(pulled.body).not.toContain('HK-001');
        const usage = await database.prepare('SELECT COALESCE(SUM(ok_count), 0) AS n FROM output_quota_usage WHERE output_id = ?')
            .bind(output.id).first<{ n: number }>();
        expect(Number(usage?.n ?? 0)).toBe(1);
        const row = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(row?.version)).toBe(2);
    });

    it('uses raw normalized nodes for operator preview instead of re-processing the saved snapshot', async () => {
        await resetDb();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const createRes = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Raw preview', kind: 'self',
                payload: 'ss://YWVzLTEyOC1nY206cHdyZDE=@raw.example.com:443#HK-Test',
                refreshMinutes: 0,
                operators: [{ op: 'rename_template', template: 'VIP-{name}' }],
            }),
        }), env);
        expect(createRes.status).toBe(201);
        const created = await createRes.json() as { source: { id: number } };
        const sourceId = Number(created.source.id);
        const sourceRes = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, { headers: { Cookie: cookie } }), env);
        const sourceData = await sourceRes.json() as { nodes: Array<{ name: string }> };
        expect(sourceData.nodes[0]?.name).toBe('VIP-HK-Test');

        const preview = () => app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators/preview`, {
            method: 'POST', headers,
            body: JSON.stringify({ operators: [{ op: 'rename_template', template: 'VIP-{name}' }] }),
        }), env);
        for (let i = 0; i < 2; i++) {
            const res = await preview();
            expect(res.status).toBe(200);
            const data = await res.json() as { rows: Array<{ raw: string; name: string | null; keep: boolean }>; keptCount: number };
            expect(data.keptCount).toBe(1);
            expect(data.rows[0]).toEqual({ raw: 'HK-Test', name: 'VIP-HK-Test', keep: true });
        }
    });

    it('rejects actively removing the last valid pin while keeping stale pins', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodes = await makeNodes('HK', 2);
        const sourceId = await insertSourceRow(database, { name: 'Pins active', nodes });
        const templateId = await defaultTemplateId(database);
        const validPin = nodes[0]!.nodeKey;
        const stalePin = 'missing-pin';
        const createRes = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Pins test', format: 'clash', selection: { sources: [sourceId], mode: 'pins', pins: [validPin, stalePin] },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(createRes.status).toBe(201);
        const created = await createRes.json() as { output: { id: number; version: number } };
        const putSelection = (pins: string[]) => app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version: created.output.version, selection: { sources: [sourceId], mode: 'pins', pins } }),
        }), env);
        expect((await putSelection([stalePin])).status).toBe(400);

        await database.prepare('UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = ? WHERE id = ?')
            .bind(JSON.stringify([nodes[1]]), 'natural-drop', sourceId).run();
        expect((await putSelection([validPin, stalePin])).status).toBe(200);
    });

    it('computes mobile flow chips from the actual filtered contribution per source', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = [...await makeNodes('HK', 2), ...await makeNodes('JP', 1)];
        const sourceId = await insertSourceRow(database, { name: 'FilterSrc', nodes });
        const token = randomToken('hgr_');
        await createTestOutput(database, token, { sourceIds: [sourceId], mode: 'filter', keyword: 'HK' });
        const page = await app.fetch(new Request('http://hangar.test/admin', { headers: { Cookie: cookie } }), env);
        const html = await page.text();
        expect(html).toContain('class="flow-path"');
        expect(html).toContain(`data-flow-source="${sourceId}"`);
    });

    it('keeps template preview group plan identical to real rendered Clash groups', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = [...await makeNodes('HK', 1), ...await makeNodes('JP', 1)];
        const sourceId = await insertSourceRow(database, { name: 'Preview groups', nodes });
        for (const preset of ['minimal', 'balanced', 'comprehensive']) {
            const draft = {
                base_preset: preset, group_by_country: true, auto_select: true, custom_rules_json: '[]',
            };
            const res = await app.fetch(new Request('http://hangar.test/admin/api/templates/preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({ ...draft, sourceIds: [sourceId] }),
            }), env);
            expect(res.status).toBe(200);
            const preview = await res.json() as { groups: Array<{ name: string; members: string[] }> };
            const actualText = await renderFromNodesAndTemplate(nodes, draft, 'clash');
            const actual = yaml.load(actualText) as { 'proxy-groups'?: Array<{ name?: unknown; proxies?: unknown }> };
            const actualNames = (actual['proxy-groups'] ?? []).map(group => String(group.name ?? ''));
            expect(preview.groups.map(group => group.name)).toEqual(actualNames);
            if (preset !== 'balanced') expect(preview.groups.length).toBeGreaterThan(2);
        }
    });

    it('preserves raw upstream quota bytes on name-only output edits', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Airport bytes', kind: 'airport', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceId], policyTemplateId: templateId,
            quotaMode: 'upstream', quotaLimitBytes: 1234567,
            userinfoMode: 'pinned', userinfoSourceId: sourceId,
        });
        const editPage = await app.fetch(new Request(`http://hangar.test/admin/outputs/${Number(output.id)}/edit`, {
            headers: { Cookie: cookie },
        }), env);
        const html = await editPage.text();
        expect(html).toContain(`const initialQuotaGiB=${JSON.stringify(String(1234567 / 1073741824))}`);
        const updated = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                version: Number(output.version), name: 'Renamed output', enabled: true,
                selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: templateId,
                quotaMode: 'upstream', quotaPeriod: 'monthly',
                userinfoMode: 'pinned', userinfoSourceId: sourceId,
            }),
        }), env);
        expect(updated.status).toBe(200);
        const row = await database.prepare('SELECT quota_limit_bytes FROM outputs WHERE id = ?').bind(output.id).first<{ quota_limit_bytes: number }>();
        expect(Number(row?.quota_limit_bytes)).toBe(1234567);
    });

    it('deduplicates repeated source ids when loading output nodes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Dup source', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                name: 'Duplicate ids', format: 'clash',
                selection: { sources: [sourceId, sourceId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(created.status).toBe(201);
        const data = await created.json() as { output: { id: number } };
        const preview = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${data.output.id}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}',
        }), env);
        expect(preview.status).toBe(200);
        const previewData = await preview.json() as { nodeCount: number };
        expect(previewData.nodeCount).toBe(1);
    });

    it('clears output caches and promotes raw snapshots when accepting a pending source', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Pending accept', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, {
            sourceIds: [sourceId], policyTemplateId: templateId, quotaMode: 'pulls', quotaLimit: 5,
        });
        const first = await handleSubPull(database, token, {});
        expect(first.status).toBe(200);
        expect(first.body).toContain('HK-001');
        await database.prepare(
            "INSERT OR REPLACE INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'old', 'OLD-HK', 6, 1)"
        ).bind(output.id).run();

        const pendingNodes = await makeNodes('JP', 1);
        const pendingJson = JSON.stringify(pendingNodes);
        await database.prepare(
            `UPDATE sources SET status = 'pending_review', pending_ops_version = ops_version, pending_content_version = content_version,
               pending_raw_nodes_json = ?, pending_nodes_json = ?, pending_snapshot_hash = 'pending-hash',
               pending_diff_summary = '{}' WHERE id = ?`
        ).bind(pendingJson, pendingJson, sourceId).run();
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: 'pending-hash' }),
        }), env);
        expect(accept.status).toBe(200);

        const sourceRow = await database.prepare('SELECT raw_nodes_json, nodes_json, status FROM sources WHERE id = ?')
            .bind(sourceId).first<{ raw_nodes_json: string; nodes_json: string; status: string }>();
        expect(sourceRow?.status).toBe('idle');
        expect(sourceRow?.raw_nodes_json).toBe(pendingJson);
        expect(sourceRow?.nodes_json).toBe(pendingJson);
        const outputRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(outputRow?.version)).toBe(2);
        expect(outputRow?.rendered_cache).toBeNull();
        expect(outputRow?.cache_key).toBeNull();
        expect(await getPrevCache(database, Number(output.id))).toBeNull();

        const second = await handleSubPull(database, token, {});
        expect(second.status).toBe(200);
        expect(second.body).toContain('JP-001');
        expect(second.body).not.toContain('HK-001');
    });

    it('invalidates outputs that start referencing a source before its disable batch commits', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Late ref', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        let lateOutputId = 0;
        const racingDb = interceptBatch(database, async () => {
            const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({
                    name: 'Late output', format: 'clash',
                    selection: { sources: [sourceId], mode: 'all' },
                    policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
                }),
            }), env);
            expect(created.status).toBe(201);
            lateOutputId = Number(((await created.json()) as { output: { id: number } }).output.id);
        });
        const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ version: 1, enabled: false }),
        }), { ...env, DB: racingDb });
        expect(res.status).toBe(200);
        expect(lateOutputId).toBeGreaterThan(0);
        const row = await database.prepare('SELECT version, cache_state, rendered_cache, cache_key FROM outputs WHERE id = ?')
            .bind(lateOutputId).first<Row>();
        expect(Number(row?.version)).toBe(2);
        expect(row?.cache_state).toBe('dirty');
        expect(row?.rendered_cache).toBeNull();
        expect(row?.cache_key).toBeNull();
    });

    it('rejects refresh snapshot writes after the source claim lease expires', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Expired lease', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId] });
        const expiredAt = Math.floor(Date.now() / 1000) - 10;
        await database.prepare('UPDATE sources SET claim_id = ?, claim_until = ? WHERE id = ?')
            .bind('stale-claim', expiredAt, sourceId).run();
        const replacement = JSON.stringify(await makeNodes('JP', 1));
        const wrote = await updateSourceWithClaimAndInvalidateOutputs(
            database, sourceId, { nodes_json: replacement, node_count: 1 }, 'stale-claim'
        );
        expect(wrote).toBe(false);
        const sourceRow = await database.prepare('SELECT nodes_json FROM sources WHERE id = ?')
            .bind(sourceId).first<{ nodes_json: string }>();
        expect(sourceRow?.nodes_json).not.toBe(replacement);
        const outputRow = await database.prepare('SELECT version FROM outputs WHERE id = ?')
            .bind(output.id).first<{ version: number }>();
        expect(Number(outputRow?.version)).toBe(1);
    });

    it('does not keep an old raw snapshot when accepting a pending snapshot without raw nodes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const oldNodes = JSON.stringify(await makeNodes('HK', 1));
        const sourceId = await insertSourceRow(database, { name: 'Legacy pending', nodes: await makeNodes('HK', 1) });
        await database.prepare("UPDATE sources SET raw_nodes_json = ?, ops_json = '[{\"op\":\"rename_template\",\"template\":\"X-{name}\"}]' WHERE id = ?")
            .bind(oldNodes, sourceId).run();
        const pendingNodes = await makeNodes('JP', 1);
        const pendingJson = JSON.stringify(pendingNodes);
        await database.prepare(
            `UPDATE sources SET status = 'pending_review', pending_ops_version = ops_version, pending_content_version = content_version,
               pending_raw_nodes_json = NULL, pending_nodes_json = ?, pending_snapshot_hash = 'legacy-pending',
               pending_diff_summary = '{}' WHERE id = ?`
        ).bind(pendingJson, sourceId).run();
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: 'legacy-pending' }),
        }), env);
        expect(accept.status).toBe(200);
        const row = await database.prepare('SELECT raw_nodes_json, nodes_json FROM sources WHERE id = ?')
            .bind(sourceId).first<{ raw_nodes_json: string | null; nodes_json: string }>();
        expect(row?.raw_nodes_json).toBeNull();
        expect(row?.nodes_json).toBe(pendingJson);
    });
});

describe('Hangar fifth review regressions', () => {
    it('binds pending accept and discard to the snapshot hash and ops version the admin saw', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Pending binding', nodes: await makeNodes('HK', 1) });
        const pendingA = await makeNodes('JP', 1);
        const pendingAJson = JSON.stringify(pendingA);
        await database.prepare(
            `UPDATE sources SET status = 'pending_review', pending_ops_version = ops_version, pending_content_version = content_version,
               pending_raw_nodes_json = ?, pending_nodes_json = ?, pending_snapshot_hash = 'hash-A',
               pending_diff_summary = '{}' WHERE id = ?`
        ).bind(pendingAJson, pendingAJson, sourceId).run();
        const pageA = await app.fetch(new Request(`http://hangar.test/admin/sources/${sourceId}`, { headers: { Cookie: cookie } }), env);
        const htmlA = await pageA.text();
        expect(htmlA).toContain('id="pendingSnapshotHash" value="hash-A"');
        expect(htmlA).toContain('id="pendingOpsVersion" value="1"');
        expect(htmlA).toContain('expectedSnapshotHash');

        const pendingB = await makeNodes('TW', 1);
        const pendingBJson = JSON.stringify(pendingB);
        await database.prepare(
            `UPDATE sources SET pending_raw_nodes_json = ?, pending_nodes_json = ?, pending_snapshot_hash = 'hash-B',
               pending_diff_summary = '{}' WHERE id = ?`
        ).bind(pendingBJson, pendingBJson, sourceId).run();

        const staleAccept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: 'hash-A' }),
        }), env);
        expect(staleAccept.status).toBe(409);
        const staleDiscard = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/discard-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: 'hash-A' }),
        }), env);
        expect(staleDiscard.status).toBe(409);
        const missing = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: '{}',
        }), env);
        expect(missing.status).toBe(400);
        let row = await database.prepare('SELECT status, pending_snapshot_hash FROM sources WHERE id = ?')
            .bind(sourceId).first<Row>();
        expect(row?.status).toBe('pending_review');
        expect(row?.pending_snapshot_hash).toBe('hash-B');

        const freshAccept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: 'hash-B' }),
        }), env);
        expect(freshAccept.status).toBe(200);
        row = await database.prepare('SELECT status, nodes_json FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.status).toBe('idle');
        expect(row?.nodes_json).toBe(pendingBJson);
    });

    it('keeps output state inert when a repeated same-second accept fails', async () => {
        await resetDb();
        const database = db();
        const sourceId = await insertSourceRow(database, { name: 'Accept once', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId] });
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        const pendingNodes = await makeNodes('JP', 1);
        const pendingJson = JSON.stringify(pendingNodes);
        await database.prepare(
            `UPDATE sources SET status = 'pending_review', pending_ops_version = ops_version, pending_content_version = content_version,
               pending_raw_nodes_json = ?, pending_nodes_json = ?, pending_snapshot_hash = 'accept-once',
               pending_diff_summary = '{}' WHERE id = ?`
        ).bind(pendingJson, pendingJson, sourceId).run();
        expect(await acceptPendingSource(database, sourceId, 1, 'accept-once')).toBe(true);
        let outputRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(outputRow?.version)).toBe(2);
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        outputRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(outputRow?.cache_state).toBe('clean');
        expect(String(outputRow?.rendered_cache ?? '')).toContain('JP-001');
        const cleanVersion = Number(outputRow?.version);
        const cleanCacheKey = String(outputRow?.cache_key ?? '');

        expect(await acceptPendingSource(database, sourceId, 1, 'accept-once')).toBe(false);
        outputRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(outputRow?.version)).toBe(cleanVersion);
        expect(outputRow?.cache_state).toBe('clean');
        expect(String(outputRow?.cache_key ?? '')).toBe(cleanCacheKey);
        expect(String(outputRow?.rendered_cache ?? '')).toContain('JP-001');
    });

    it('uses source config version CAS so a stale page cannot overwrite a newer disable', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'CAS source', nodes: await makeNodes('HK', 1) });
        const put = (body: Record<string, unknown>) => app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify(body),
        }), env);
        expect((await put({ version: 1, enabled: false })).status).toBe(200);
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.enabled)).toBe(0);
        expect(Number(row?.version)).toBe(2);

        const stale = await put({ version: 1, name: 'Stale rename', enabled: true });
        expect(stale.status).toBe(409);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.name).toBe('CAS source');
        expect(Number(row?.enabled)).toBe(0);
        expect(Number(row?.version)).toBe(2);
        expect((await put({ name: 'No version' })).status).toBe(400);

        const page = await app.fetch(new Request(`http://hangar.test/admin/sources/${sourceId}`, { headers: { Cookie: cookie } }), env);
        const html = await page.text();
        expect(html).toContain('id="srcVersion" value="2"');
        expect(html).toContain('version:Number(document.getElementById(\'srcVersion\').value||1)');

        expect((await put({ version: 2, name: 'Fresh rename' })).status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.name).toBe('Fresh rename');
        expect(Number(row?.enabled)).toBe(0);
        expect(Number(row?.version)).toBe(3);
    });

    it('keeps operator saves out while a refresh claim is active and reports pending snapshots accurately', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const payload = Array.from({ length: 10 }, (_, index) => {
            const name = index < 3 ? `HK-${index + 1}` : `JP-${index + 1}`;
            return `ss://YWVzLTEyOC1nY206cHdyZDE=@node${index + 1}.example.com:443#${name}`;
        }).join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Ops state machine', kind: 'self', payload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const future = Math.floor(Date.now() / 1000) + 180;
        await database.prepare("UPDATE sources SET claim_id = 'active-refresh', claim_until = ? WHERE id = ?").bind(future, sourceId).run();
        const opsOne = [{ op: 'rename_template', template: 'VIP-{name}' }];
        const blocked = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: opsOne, expectedOpsVersion: 1 }),
        }), env);
        expect(blocked.status).toBe(409);
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.ops_version)).toBe(1);
        expect(row?.ops_json).toBe('[]');
        expect(row?.claim_id).toBe('active-refresh');

        await database.prepare("UPDATE sources SET claim_id = NULL, claim_until = NULL WHERE id = ?").bind(sourceId).run();
        const saved = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: opsOne, expectedOpsVersion: 1 }),
        }), env);
        expect(saved.status).toBe(200);
        const savedBody = await saved.json() as { opsVersion: number; refreshStatus: string };
        expect(savedBody).toMatchObject({ opsVersion: 2, refreshStatus: 'refreshed' });
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.ops_version)).toBe(2);
        expect(row?.claim_id).toBeNull();
        expect(String(row?.nodes_json ?? '')).toContain('VIP-HK-1');

        const staleOps = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [], expectedOpsVersion: 1 }),
        }), env);
        expect(staleOps.status).toBe(409);

        const pendingOps = [{ op: 'filter_include', pattern: 'HK' }];
        const pendingSave = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: pendingOps, expectedOpsVersion: 2 }),
        }), env);
        expect(pendingSave.status).toBe(200);
        expect(await pendingSave.json()).toMatchObject({ opsVersion: 3, refreshStatus: 'pending_review' });
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.status).toBe('pending_review');
        expect(Number(row?.pending_ops_version)).toBe(3);
        const pendingHash = String(row?.pending_snapshot_hash ?? '');
        expect(pendingHash).not.toBe('');
        const acceptWithOldVersion = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(acceptWithOldVersion.status).toBe(409);
        const acceptFresh = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 3, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(acceptFresh.status).toBe(200);
    });

    it('excludes disabled sources from overview available nodes and removes the mobile 860px floor', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        await insertSourceRow(database, { name: 'Online', nodes: await makeNodes('HK', 2), enabled: 1 });
        await insertSourceRow(database, { name: 'Offline', nodes: await makeNodes('JP', 3), enabled: 0 });
        const overview = await app.fetch(new Request('http://hangar.test/admin', { headers: { Cookie: cookie } }), env);
        const html = await overview.text();
        expect(html).toContain('共 2 个可用节点');
        expect(html).not.toContain('共 5 个可用节点');
        const outputsPage = await app.fetch(new Request('http://hangar.test/admin/outputs', { headers: { Cookie: cookie } }), env);
        const outputsHtml = await outputsPage.text();
        const cssForMobile = await (await app.fetch(new Request('http://hangar.test/hangar.css'), env)).text();
        expect(cssForMobile).toContain('.out-inner{min-width:0}');
        expect(cssForMobile).toContain('.out-list{overflow-x:visible}');
    });

    it('returns stale pin rebind suggestions by matchIndex or name+proto and renders manual rebind controls', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodes = await normalizeProxies([{
            tag: 'HK-001', type: 'shadowsocks', server: 'hk-1.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1',
        }]);
        const sourceId = await insertSourceRow(database, { name: 'Pin suggestions', nodes });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Pin suggestions output', format: 'clash',
                selection: { sources: [sourceId], mode: 'pins', pins: [nodes[0]!.nodeKey] },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(created.status).toBe(201);
        const createdData = await created.json() as { output: { id: number } };
        const outputId = Number(createdData.output.id);
        const stored = await database.prepare('SELECT selection_json FROM outputs WHERE id = ?').bind(outputId).first<{ selection_json: string }>();
        const storedSelection = JSON.parse(String(stored?.selection_json ?? '{}')) as { pinMeta?: Record<string, { name: string; matchIndex: string }> };
        expect(storedSelection.pinMeta?.[nodes[0]!.nodeKey]?.name).toBe('HK-001');

        const rotated = await normalizeProxies([{
            tag: 'HK-001', type: 'shadowsocks', server: 'hk-1.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw2',
        }]);
        await database.prepare("UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = 'rotated' WHERE id = ?")
            .bind(JSON.stringify(rotated), sourceId).run();
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const detailData = await detail.json() as { stalePins: Array<{ pin: string; meta: { name: string } | null; suggestions: Array<{ nodeKey: string; name: string; proto: string; reason: string }> }> };
        expect(detailData.stalePins).toHaveLength(1);
        expect(detailData.stalePins[0]!.pin).toBe(nodes[0]!.nodeKey);
        expect(detailData.stalePins[0]!.meta?.name).toBe('HK-001');
        expect(detailData.stalePins[0]!.suggestions[0]).toMatchObject({ nodeKey: rotated[0]!.nodeKey, name: 'HK-001', proto: 'shadowsocks', reason: 'match_index' });
        const editPage = await app.fetch(new Request(`http://hangar.test/admin/outputs/${outputId}/edit`, { headers: { Cookie: cookie } }), env);
        const editHtml = await editPage.text();
        expect(editHtml).toContain('pin-rebind');
        expect(editHtml).toContain('建议重绑');
        expect(editHtml).toContain('候选：<strong>HK-001</strong>');

        const renamed = await normalizeProxies([{
            tag: 'HK-001', type: 'shadowsocks', server: 'other.example.com', server_port: 8443, method: 'aes-128-gcm', password: 'pw3',
        }]);
        await database.prepare("UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = 'renamed' WHERE id = ?")
            .bind(JSON.stringify(renamed), sourceId).run();
        const detail2 = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const detail2Data = await detail2.json() as { stalePins: Array<{ suggestions: Array<{ nodeKey: string; reason: string }> }> };
        expect(detail2Data.stalePins[0]!.suggestions[0]).toMatchObject({ nodeKey: renamed[0]!.nodeKey, reason: 'name_proto' });
    });

    it('previews config with response headers, predicted cache path and diagnosis details', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Preview source', nodes: await makeNodes('HK', 1) });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Preview diagnostics', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(created.status).toBe(201);
        const createdData = await created.json() as { output: { id: number }; token: string };
        const previewUrl = `http://hangar.test/admin/api/outputs/${createdData.output.id}/preview`;
        const first = await app.fetch(new Request(previewUrl, { method: 'POST', headers, body: '{}' }), env);
        expect(first.status).toBe(200);
        const firstData = await first.json() as {
            cachePath: string; sourceCount: number; nodeCount: number;
            headers: Record<string, string>; diagnosis: { httpStatus: number; reason: string };
        };
        expect(firstData.cachePath).toBe('lazy');
        expect(firstData.sourceCount).toBe(1);
        expect(firstData.nodeCount).toBe(1);
        expect(firstData.headers).toMatchObject({
            'Content-Type': 'text/yaml; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Hangar-Cache': 'lazy',
        });
        expect(firstData.diagnosis).toMatchObject({ httpStatus: 200, reason: 'ok' });

        expect((await handleSubPull(database, createdData.token, {})).status).toBe(200);
        const second = await app.fetch(new Request(previewUrl, { method: 'POST', headers, body: '{}' }), env);
        const secondData = await second.json() as { cachePath: string; headers: Record<string, string> };
        expect(secondData.cachePath).toBe('hit');
        expect(secondData.headers['X-Hangar-Cache']).toBe('hit');
        const outputsPage = await app.fetch(new Request(`http://hangar.test/admin/outputs/${createdData.output.id}`, { headers: { Cookie: cookie } }), env);
        const outputsHtml = await outputsPage.text();
        expect(outputsHtml).toContain('id="previewMeta"');
        expect(outputsHtml).toContain('id="previewHeaders"');
    });
});

describe('Hangar sixth review regressions', () => {
    it('recomputes a disabled source snapshot from raw nodes when re-enabled with newer operators', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Disabled ops', kind: 'self', payload: SELF_TEXT, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const templates = await app.fetch(new Request('http://hangar.test/admin/api/templates', { headers: { Cookie: cookie } }), env);
        const templateId = Number(((await templates.json()) as { templates: Array<{ id: number; is_default: number }> }).templates.find(t => t.is_default === 1)?.id);
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Disabled ops output', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(createdOut.status).toBe(201);
        const token = String(((await createdOut.json()) as { token: string }).token);

        const disable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        expect(disable.status).toBe(200);
        const opsSave = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers,
            body: JSON.stringify({ operators: [{ op: 'filter_exclude', pattern: 'JP-01' }], expectedOpsVersion: 1 }),
        }), env);
        expect(opsSave.status).toBe(200);
        expect(await opsSave.json()).toMatchObject({ opsVersion: 2, refreshStatus: 'skipped_disabled' });
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.ops_version)).toBe(2);
        expect(Number(row?.snapshot_ops_version)).toBe(1);
        expect(String(row?.nodes_json ?? '')).toContain('JP-01');

        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.snapshot_ops_version)).toBe(2);
        expect(Number(row?.node_count)).toBe(1);
        expect(String(row?.nodes_json ?? '')).toContain('HK-01');
        expect(String(row?.nodes_json ?? '')).not.toContain('JP-01');
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('HK-01');
        expect(pulled.body).not.toContain('JP-01');
    });

    it('shows only enabled candidates in the pin pool and removes the old pin on manual rebind', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodesA = await normalizeProxies([{
            tag: 'HK-01', type: 'shadowsocks', server: 'a.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pwA',
        }]);
        const nodesB = await normalizeProxies([{
            tag: 'HK-01', type: 'shadowsocks', server: 'b.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pwB',
        }]);
        const sourceA = await insertSourceRow(database, { name: 'Dual A', nodes: nodesA });
        const sourceB = await insertSourceRow(database, { name: 'Dual B', nodes: nodesB });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Dual pin output', format: 'clash',
                selection: { sources: [sourceA, sourceB], mode: 'pins', pins: [nodesA[0]!.nodeKey] },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(created.status).toBe(201);
        const createdData = await created.json() as { output: { id: number }; token: string };
        const outputId = Number(createdData.output.id);
        const pinA = nodesA[0]!.nodeKey;
        const pinB = nodesB[0]!.nodeKey;

        const disableA = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        expect(disableA.status).toBe(200);
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${outputId}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        expect(html).not.toMatch(new RegExp(`<input[^>]*class="pin-check"[^>]*value="${pinA}"`));
        expect(html).toMatch(new RegExp(`<input[^>]*class="pin-check"[^>]*value="${pinB}"`));
        expect(html).toMatch(new RegExp(`<input[^>]*class="pin-check-stale"[^>]*value="${pinA}"`));
        expect(html).toContain('pin-rebind');
        expect(html).toContain(`data-target="${pinB}"`);
        expect(html).toContain('const selectedPins=new Set(');

        const current = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const version = Number(((await current.json()) as { output: { version: number } }).output.version);
        const rebind = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version, selection: { sources: [sourceA, sourceB], mode: 'pins', pins: [pinB] } }),
        }), env);
        expect(rebind.status).toBe(200);
        const enableA = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, enabled: true }),
        }), env);
        expect(enableA.status).toBe(200);
        const pulled = await handleSubPull(database, createdData.token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('b.example.com');
        expect(pulled.body).not.toContain('a.example.com');
    });

    it('previews the actual prev cache body and subscription-userinfo headers', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Preview cache source', kind: 'airport', nodes: await makeNodes('HK', 1) });
        const now = Math.floor(Date.now() / 1000);
        await database.prepare('UPDATE sources SET traffic_json = ?, traffic_at = ? WHERE id = ?')
            .bind(JSON.stringify({ upload: 111, download: 222, total: 999, expire: 4102444800 }), now, sourceId).run();
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Preview prev output', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'pinned', userinfoSourceId: sourceId,
            }),
        }), env);
        expect(created.status).toBe(201);
        const createdData = await created.json() as { output: { id: number }; token: string };
        const outputId = Number(createdData.output.id);
        await database.prepare("UPDATE outputs SET cache_state = 'dirty', cache_key = NULL, rendered_cache = NULL, render_backoff_until = ?, render_started_at = NULL WHERE id = ?")
            .bind(now + 600, outputId).run();
        await database.prepare("INSERT OR REPLACE INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'old-key', 'OLD-PREV-BODY', 13, 1)")
            .bind(outputId).run();
        const changedNodes = await makeNodes('JP', 1);
        await database.prepare('UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = ? WHERE id = ?')
            .bind(JSON.stringify(changedNodes), 'changed-snapshot', sourceId).run();

        const preview = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}/preview`, {
            method: 'POST', headers, body: '{}',
        }), env);
        expect(preview.status).toBe(200);
        const data = await preview.json() as {
            text: string; cachePath: string; textOrigin: string; headers: Record<string, string>;
        };
        expect(data.cachePath).toBe('prev');
        expect(data.textOrigin).toBe('cache');
        expect(data.text).toBe('OLD-PREV-BODY');
        expect(data.headers['X-Hangar-Cache']).toBe('prev');
        expect(data.headers['subscription-userinfo']).toBe('upload=111; download=222; total=999; expire=4102444800');

        const pulled = await handleSubPull(database, createdData.token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.cachePath).toBe('prev');
        expect(pulled.body).toBe('OLD-PREV-BODY');
        expect(pulled.subscriptionUserinfo).toBe(data.headers['subscription-userinfo']);
    });

    it('keeps a refresh interval changed during an in-flight refresh', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Schedule race', kind: 'self', payload: SELF_TEXT, refreshMinutes: 360 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        let changed = false;
        const racingDb = interceptFirst(database, 'snapshot_hash', async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
                method: 'PUT', headers, body: JSON.stringify({ version: 1, refreshMinutes: 60 }),
            }), env);
            expect(res.status).toBe(200);
            changed = true;
        });
        const refreshed = await refreshSource(racingDb, new CryptoBox(TEST_ENV.ENCRYPTION_KEY!), sourceId);
        expect(refreshed.status).toBe('ok');
        expect(changed).toBe(true);
        const row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.refresh_minutes)).toBe(60);
        expect(Number(row?.version)).toBe(2);
        const delta = Number(row?.next_due_at) - Math.floor(Date.now() / 1000);
        expect(delta).toBeGreaterThan(3500);
        expect(delta).toBeLessThanOrEqual(3700);
    });

    it('renders a mobile source card list with actions in the first screen', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        await insertSourceRow(database, { name: 'Mobile source', refreshMinutes: 60 });
        const page = await app.fetch(new Request('http://hangar.test/admin/sources', { headers: { Cookie: cookie } }), env);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain('entity-card');
        expect(html).toContain('entity-actions');
        expect(html).toContain('data-kind=');
        expect(html).toContain('refresh-btn');
    });
});

describe('Hangar seventh review regressions', () => {
    const ssLink = (server: string, name: string) => `ss://YWVzLTEyOC1nY206cHdkMQ==@${server}:443#${name}`;
    const fourNodes = ['n1', 'n2', 'n3', 'n4'].map((server, index) => ssLink(`${server}.example.com`, `N${index + 1}`)).join('\n');
    const fourNodesChanged = [ssLink('n1b.example.com', 'N1'), ...['n2', 'n3', 'n4'].map((server, index) => ssLink(`${server}.example.com`, `N${index + 2}`))].join('\n');

    it('rejects an in-flight normal snapshot write after source payload changes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Payload guard', kind: 'self', payload: fourNodes, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        let changed = false;
        const racingDb = interceptFirst(database, 'snapshot_hash', async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
                method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: fourNodesChanged }),
            }), env);
            expect(res.status).toBe(200);
            changed = true;
        });
        await expect(refreshSource(racingDb, new CryptoBox(TEST_ENV.ENCRYPTION_KEY!), sourceId)).rejects.toThrow();
        expect(changed).toBe(true);
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.content_version)).toBe(2);
        expect(Number(row?.snapshot_content_version)).toBe(1);
        expect(String(row?.nodes_json ?? '')).toContain('n1.example.com');
        expect(String(row?.nodes_json ?? '')).not.toContain('n1b.example.com');
        expect(row?.claim_id).toBeNull();

        const refreshed = await refreshSource(database, new CryptoBox(TEST_ENV.ENCRYPTION_KEY!), sourceId);
        expect(refreshed.status).toBe('ok');
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(String(row?.nodes_json ?? '')).toContain('n1b.example.com');
        expect(Number(row?.snapshot_content_version)).toBe(2);
        expect(Number(row?.content_version)).toBe(2);
    });

    it('rejects an in-flight pending snapshot write after source payload changes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Pending payload guard', kind: 'self', payload: fourNodes, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const oneNode = ssLink('only.example.com', 'ONLY');
        const twoNodes = [ssLink('two1.example.com', 'TWO1'), ssLink('two2.example.com', 'TWO2')].join('\n');
        const firstChange = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: oneNode }),
        }), env);
        expect(firstChange.status).toBe(200);
        let changed = false;
        const racingDb = interceptFirst(database, 'pending_snapshot_hash', async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
                method: 'PUT', headers, body: JSON.stringify({ version: 2, payload: twoNodes }),
            }), env);
            expect(res.status).toBe(200);
            changed = true;
        });
        await expect(refreshSource(racingDb, new CryptoBox(TEST_ENV.ENCRYPTION_KEY!), sourceId)).rejects.toThrow();
        expect(changed).toBe(true);
        const row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.content_version)).toBe(3);
        expect(Number(row?.snapshot_content_version)).toBe(1);
        expect(row?.status).toBe('idle');
        expect(row?.pending_snapshot_hash).toBeNull();
        expect(row?.pending_content_version).toBeNull();
        expect(String(row?.nodes_json ?? '')).toContain('n1.example.com');
        expect(row?.claim_id).toBeNull();
    });

    it('rejects accepting a pending snapshot that belongs to an older payload version', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Accept payload guard', kind: 'self', payload: fourNodes, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const oneNode = ssLink('only.example.com', 'ONLY');
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: oneNode }),
        }), env);
        const pendingResult = await refreshSource(database, new CryptoBox(TEST_ENV.ENCRYPTION_KEY!), sourceId);
        expect(pendingResult.status).toBe('pending_review');
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        const pendingHash = String(row?.pending_snapshot_hash ?? '');
        expect(Number(row?.pending_content_version)).toBe(2);
        const twoNodes = [ssLink('two1.example.com', 'TWO1'), ssLink('two2.example.com', 'TWO2')].join('\n');
        const secondChange = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, payload: twoNodes }),
        }), env);
        expect(secondChange.status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.content_version)).toBe(3);
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(accept.status).toBe(409);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.status).toBe('pending_review');
        expect(Number(row?.node_count)).toBe(4);
    });

    it('requires expectedOpsVersion on operator saves so missing versions cannot clear rules', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Ops version required', kind: 'self', payload: SELF_TEXT, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const opsOne = [{ op: 'rename_template', template: 'KEEP-{name}' }];
        const saved = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: opsOne, expectedOpsVersion: 1 }),
        }), env);
        expect(saved.status).toBe(200);
        const stale = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [], expectedOpsVersion: 1 }),
        }), env);
        expect(stale.status).toBe(409);
        const missing = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [] }),
        }), env);
        expect(missing.status).toBe(400);
        const nullVersion = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [], expectedOpsVersion: null }),
        }), env);
        expect(nullVersion.status).toBe(400);
        const row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.ops_version)).toBe(2);
        expect(String(row?.ops_json ?? '')).toContain('KEEP-{name}');
    });

    it('applies the large-change pending gate when re-enabling a source recomputed from raw nodes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const payload = [ssLink('h1.example.com', 'HK-1'), ssLink('j1.example.com', 'JP-1'), ssLink('j2.example.com', 'JP-2'), ssLink('j3.example.com', 'JP-3')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Reenable gate', kind: 'self', payload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const templateId = await defaultTemplateId(database);
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Reenable gate output', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
                policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        expect(createdOut.status).toBe(201);
        const token = String(((await createdOut.json()) as { token: string }).token);
        const firstOps = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [{ op: 'filter_include', pattern: 'HK' }], expectedOpsVersion: 1 }),
        }), env);
        expect(firstOps.status).toBe(200);
        expect(await firstOps.json()).toMatchObject({ opsVersion: 2, refreshStatus: 'pending_review' });
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        const pendingHash = String(row?.pending_snapshot_hash ?? '');
        const discard = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/discard-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(discard.status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.status).toBe('idle');
        expect(Number(row?.node_count)).toBe(4);

        const disable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        expect(disable.status).toBe(200);
        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        expect(((await enable.json()) as { source: { status: string; node_count: number } }).source).toMatchObject({ status: 'pending_review', node_count: 4 });
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(JSON.parse(String(row?.pending_nodes_json ?? '[]')).length).toBe(1);
        expect(Number(row?.snapshot_ops_version)).toBe(1);
        const oldPull = await handleSubPull(database, token, {});
        expect(oldPull.status).toBe(200);
        expect(oldPull.body).toContain('JP-1');

        const newHash = String(row?.pending_snapshot_hash ?? '');
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: newHash }),
        }), env);
        expect(accept.status).toBe(200);
        const newPull = await handleSubPull(database, token, {});
        expect(newPull.status).toBe(200);
        expect(newPull.body).toContain('HK-1');
        expect(newPull.body).not.toContain('JP-1');
    });

    it('recomputes historical raw snapshots even when ops and snapshot versions were both 1', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const rawNodes = await makeNodes('HK', 2);
        const oldNodes = await makeNodes('JP', 1);
        const sourceId = await insertSourceRow(database, { name: 'Legacy raw mismatch', nodes: oldNodes, enabled: 0 });
        await database.prepare("UPDATE sources SET raw_nodes_json = ?, ops_json = '[]', snapshot_ops_version = 1, snapshot_content_version = 1 WHERE id = ?")
            .bind(JSON.stringify(rawNodes), sourceId).run();
        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        const enableBody = await enable.json() as { source: { status: string } };
        expect(enableBody.source.status).toBe('pending_review');
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(JSON.parse(String(row?.pending_nodes_json ?? '[]')).length).toBe(2);
        expect(JSON.parse(String(row?.nodes_json ?? '[]')).length).toBe(1);
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers,
            body: JSON.stringify({ expectedOpsVersion: 1, expectedSnapshotHash: String(row?.pending_snapshot_hash ?? '') }),
        }), env);
        expect(accept.status).toBe(200);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.node_count)).toBe(2);
    });

    it('backfills legacy pin metadata from raw names, matches by rawName+proto and updates the candidate pool from selected sources', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const longName = 'HK-RAW-' + 'VERYLONGNAME'.repeat(5);
        const rawNode = (await normalizeProxies([{
            tag: longName, type: 'shadowsocks', server: 'old.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1',
        }]))[0]!;
        const processedNode = { ...rawNode, name: 'VIP-RENAMED' };
        const sourceId = await insertSourceRow(database, { name: 'Backfill meta source', nodes: [processedNode] });
        await database.prepare("UPDATE sources SET raw_nodes_json = ?, ops_json = '[{\"op\":\"rename_template\",\"template\":\"VIP-{name}\"}]' WHERE id = ?")
            .bind(JSON.stringify([rawNode]), sourceId).run();
        const secondNode = (await normalizeProxies([{
            tag: 'SECOND', type: 'shadowsocks', server: 'second.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw2',
        }]))[0]!;
        const secondSourceId = await insertSourceRow(database, { name: 'Unselected candidate source', nodes: [secondNode] });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceId], mode: 'pins', pins: [rawNode.nodeKey] });
        const firstDetail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, { headers: { Cookie: cookie } }), env);
        expect(firstDetail.status).toBe(200);
        const outputRow = await database.prepare('SELECT selection_json FROM outputs WHERE id = ?').bind(output.id).first<{ selection_json: string }>();
        const stored = JSON.parse(String(outputRow?.selection_json ?? '{}')) as { pinMeta?: Record<string, { name: string }> };
        expect(stored.pinMeta?.[rawNode.nodeKey]?.name).toBe(longName);

        const replacement = (await normalizeProxies([{
            tag: longName, type: 'shadowsocks', server: 'new.example.com', server_port: 8443, method: 'aes-128-gcm', password: 'pw2',
        }]))[0]!;
        const replacementProcessed = { ...replacement, name: `${longName}-VIP` };
        await database.prepare('UPDATE sources SET nodes_json = ?, raw_nodes_json = ?, node_count = 1, snapshot_hash = ? WHERE id = ?')
            .bind(JSON.stringify([replacementProcessed]), JSON.stringify([replacement]), 'replacement', sourceId).run();
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, { headers: { Cookie: cookie } }), env);
        const detailData = await detail.json() as { stalePins: Array<{ meta: { name: string } | null; suggestions: Array<{ name: string; reason: string }> }> };
        expect(detailData.stalePins[0]!.meta?.name).toBe(longName);
        expect(detailData.stalePins[0]!.suggestions[0]).toMatchObject({ name: `${longName}-VIP`, reason: 'name_proto' });
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${Number(output.id)}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        expect(html).toContain('class="rebind-item"');
        expect(html).toContain('class="rebind-info"');
        expect(html).toContain(`<strong>${longName}-VIP</strong>`);
        expect(html).toContain('>改用</button>');
        expect(await (await app.fetch(new Request('http://hangar.test/hangar.css'), env)).text()).toContain('.rebind-info{');
        expect(await (await app.fetch(new Request('http://hangar.test/hangar.css'), env)).text()).toContain('overflow-wrap:anywhere');
        expect(html).toContain('function syncPinPool()');
        const secondLabel = html.match(new RegExp(`<label[^>]*class="[^"]*pin-node[^"]*"[^>]*data-source-id="${secondSourceId}"[^>]*>`))?.[0] ?? '';
        expect(secondLabel).toContain('display:none');
        const firstLabel = html.match(new RegExp(`<label[^>]*class="[^"]*pin-node[^"]*"[^>]*data-source-id="${sourceId}"[^>]*>`))?.[0] ?? '';
        expect(firstLabel).not.toContain('display:none');
    });
});

describe('Hangar eighth review regressions', () => {
    const link = (server: string, name: string) => `ss://YWVzLTEyOC1nY206cHdkMQ==@${server}:443#${name}`;

    it('re-enables with newly replaced source content instead of the old raw snapshot', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const oldPayload = [link('n1.example.com', 'N1'), link('n2.example.com', 'N2'), link('n3.example.com', 'N3'), link('n4.example.com', 'N4')].join('\n');
        const newPayload = [link('n1b.example.com', 'N1'), link('n2.example.com', 'N2'), link('n3.example.com', 'N3'), link('n4.example.com', 'N4')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Replace disabled content', kind: 'self', payload: oldPayload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const templateId = await defaultTemplateId(database);
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Replace disabled output', format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none' }),
        }), env);
        expect(createdOut.status).toBe(201);
        const token = String(((await createdOut.json()) as { token: string }).token);
        expect((await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env)).status).toBe(200);
        expect((await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, payload: newPayload }),
        }), env)).status).toBe(200);
        const blockedPull = await handleSubPull(database, token, {});
        expect(blockedPull.status).toBe(503);
        expect(blockedPull.body).not.toContain('n1.example.com');
        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 3, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        const enableBody = await enable.json() as { source: { status: string; node_count: number; snapshot_content_version: number } };
        expect(enableBody.source).toMatchObject({ status: 'idle', node_count: 4, snapshot_content_version: 2 });
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('n1b.example.com');
        expect(pulled.body).not.toContain('n1.example.com');
    });

    it('accepts a re-enable pending snapshot produced from the current content version', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const oldPayload = [link('old-h1.example.com', 'OLD-HK-1'), link('old-j1.example.com', 'OLD-JP-1'), link('old-j2.example.com', 'OLD-JP-2'), link('old-j3.example.com', 'OLD-JP-3')].join('\n');
        const newPayload = [link('new-h1.example.com', 'NEW-HK-1'), link('new-j1.example.com', 'NEW-JP-1'), link('new-j2.example.com', 'NEW-JP-2'), link('new-j3.example.com', 'NEW-JP-3')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Pending content version', kind: 'self', payload: oldPayload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const templateId = await defaultTemplateId(database);
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Pending content output', format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none' }),
        }), env);
        expect(createdOut.status).toBe(201);
        const token = String(((await createdOut.json()) as { token: string }).token);
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, payload: newPayload }),
        }), env);
        const ops = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [{ op: 'filter_include', pattern: 'NEW-HK' }], expectedOpsVersion: 1 }),
        }), env);
        expect(ops.status).toBe(200);
        expect(await ops.json()).toMatchObject({ opsVersion: 2, refreshStatus: 'skipped_disabled' });
        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 3, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        const enableData = await enable.json() as { source: { status: string; pending_content_version: number; pending_ops_version: number; node_count: number } };
        expect(enableData.source).toMatchObject({ status: 'pending_review', pending_content_version: 2, pending_ops_version: 2, node_count: 4 });
        const hiddenOld = await handleSubPull(database, token, {});
        expect(hiddenOld.status).toBe(503);
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers,
            body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: String(enableData.source && ((await database.prepare('SELECT pending_snapshot_hash FROM sources WHERE id = ?').bind(sourceId).first<{ pending_snapshot_hash: string }>())?.pending_snapshot_hash ?? '')) }),
        }), env);
        expect(accept.status).toBe(200);
        const row = await database.prepare('SELECT node_count, snapshot_content_version FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.node_count)).toBe(1);
        expect(Number(row?.snapshot_content_version)).toBe(2);
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('NEW-HK-1');
        expect(pulled.body).not.toContain('OLD-HK-1');
    });

    it('does not let GET pin metadata backfill overwrite a concurrent output save', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodes = await makeNodes('HK', 1);
        const sourceId = await insertSourceRow(database, { name: 'Backfill race source', nodes });
        const output = await createTestOutput(database, randomToken('hgr_'), { sourceIds: [sourceId], mode: 'pins', pins: [nodes[0]!.nodeKey] });
        const outputId = Number(output.id);
        let savedAll = false;
        const racingDb = interceptFirst(database, 'selection_json = ?', async () => {
            const current = await database.prepare('SELECT version FROM outputs WHERE id = ?').bind(outputId).first<{ version: number }>();
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, {
                method: 'PUT', headers,
                body: JSON.stringify({ version: Number(current?.version ?? 1), selection: { sources: [sourceId], mode: 'all' } }),
            }), env);
            expect(res.status).toBe(200);
            savedAll = true;
        });
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), { ...env, DB: racingDb });
        expect(detail.status).toBe(200);
        expect(savedAll).toBe(true);
        const latest = await database.prepare('SELECT version, selection_json FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(Number(latest?.version)).toBe(2);
        const storedSelection = JSON.parse(String(latest?.selection_json ?? '{}')) as { mode?: string };
        expect(storedSelection.mode).toBe('all');
        const detailData = await detail.json() as { output: { selection_json: string } };
        expect((JSON.parse(detailData.output.selection_json) as { mode?: string }).mode).toBe('all');
    });

    it('keeps historical pins when an identical node exists only in an unselected source', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodesA = await makeNodes('HK', 2);
        const nodesB = await makeNodes('JP', 1);
        const sourceA = await insertSourceRow(database, { name: 'Selected source A', nodes: nodesA });
        const sourceB = await insertSourceRow(database, { name: 'Unselected source B', nodes: nodesB });
        const output = await createTestOutput(database, randomToken('hgr_'), {
            sourceIds: [sourceA], mode: 'pins', pins: [nodesA[0]!.nodeKey, nodesB[0]!.nodeKey],
        });
        const outputId = Number(output.id);
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${outputId}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        const selectedMatch = html.match(/const selectedPins=new Set\((\[[^\]]*\])\);/);
        expect(selectedMatch).not.toBeNull();
        const initialPins = JSON.parse(selectedMatch![1]!) as string[];
        expect(initialPins).toContain(nodesA[0]!.nodeKey);
        expect(initialPins).toContain(nodesB[0]!.nodeKey);
        expect(html).toContain('if(mode===\'pins\')selection.pins=[...selectedPins]');
        expect(html).toMatch(new RegExp(`<input[^>]*class="pin-check-stale"[^>]*value="${nodesB[0]!.nodeKey}"`));

        const current = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const version = Number(((await current.json()) as { output: { version: number } }).output.version);
        const renamed = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version, name: 'Renamed only', selection: { sources: [sourceA], mode: 'pins', pins: [nodesA[0]!.nodeKey, nodesB[0]!.nodeKey] } }),
        }), env);
        expect(renamed.status).toBe(200);
        const saved = await database.prepare('SELECT selection_json, name FROM outputs WHERE id = ?').bind(outputId).first<Row>();
        expect(saved?.name).toBe('Renamed only');
        const savedSelection = JSON.parse(String(saved?.selection_json ?? '{}')) as { pins?: string[] };
        expect(savedSelection.pins).toEqual([nodesA[0]!.nodeKey, nodesB[0]!.nodeKey]);
    });

    it('computes rebind suggestions from selected sources before slicing to five', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const mk = async (server: string) => (await normalizeProxies([{
            tag: 'Dup-Node', type: 'shadowsocks', server, server_port: 443, method: 'aes-128-gcm', password: 'pw',
        }]))[0]!;
        const oldNode = await mk('old.example.com');
        const sourceA = await insertSourceRow(database, { name: 'Old source', nodes: [oldNode] });
        const sourceB = await insertSourceRow(database, { name: 'Unselected five', nodes: await Promise.all([1, 2, 3, 4, 5].map(i => mk(`b${i}.example.com`))) });
        const sourceCNode = await mk('c1.example.com');
        const sourceC = await insertSourceRow(database, { name: 'Selected one', nodes: [sourceCNode] });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Suggestion slice', format: 'clash', selection: { sources: [sourceA, sourceC], mode: 'pins', pins: [oldNode.nodeKey] }, policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none' }),
        }), env);
        expect(created.status).toBe(201);
        const outputId = Number(((await created.json()) as { output: { id: number } }).output.id);
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const detailData = await detail.json() as { stalePins: Array<{ suggestions: Array<{ nodeKey: string }> }> };
        expect(detailData.stalePins[0]!.suggestions).toHaveLength(1);
        expect(detailData.stalePins[0]!.suggestions[0]!.nodeKey).toBe(sourceCNode.nodeKey);
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${outputId}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        const targets = [...html.split('<script')[0]!.matchAll(/class="btn small ghost pin-rebind"[^>]*data-target="([^"]+)"/g)].map(match => match[1]);
        expect(targets).toEqual([sourceCNode.nodeKey]);
        expect(html).toContain('const editNodes=');
        expect(html).toContain('function editSuggestions(pin)');
        expect(html).toContain('out.slice(0,5)');
    });

    it('conservatively rejects migrated legacy pending snapshots until discarded and refreshed', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const payload = [link('h1.example.com', 'HK-1'), link('j1.example.com', 'JP-1'), link('j2.example.com', 'JP-2'), link('j3.example.com', 'JP-3')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Legacy pending', kind: 'self', payload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const ops = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/operators`, {
            method: 'PUT', headers, body: JSON.stringify({ operators: [{ op: 'filter_include', pattern: 'HK' }], expectedOpsVersion: 1 }),
        }), env);
        expect(ops.status).toBe(200);
        expect(await ops.json()).toMatchObject({ opsVersion: 2, refreshStatus: 'pending_review' });
        await database.prepare("UPDATE sources SET pending_content_version = NULL WHERE status = 'pending_review'").run();
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        const pendingHash = String(row?.pending_snapshot_hash ?? '');
        const accept = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/accept-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(accept.status).toBe(409);
        row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(row?.status).toBe('pending_review');
        const discard = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/discard-pending`, {
            method: 'POST', headers, body: JSON.stringify({ expectedOpsVersion: 2, expectedSnapshotHash: pendingHash }),
        }), env);
        expect(discard.status).toBe(200);
        const rowAfter = await database.prepare('SELECT status FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(rowAfter?.status).toBe('idle');
    });

    it('recovers legacy pin raw names from proxy.tag when raw nodes are unavailable', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const base = (await normalizeProxies([{
            tag: 'RAW-NAME', type: 'shadowsocks', server: 'old-tag.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1',
        }]))[0]!;
        const processed = { ...base, name: 'VIP-RENAMED' };
        const sourceId = await insertSourceRow(database, { name: 'Tag recovery source', nodes: [processed] });
        const output = await createTestOutput(database, randomToken('hgr_'), { sourceIds: [sourceId], mode: 'pins', pins: [processed.nodeKey] });
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, { headers: { Cookie: cookie } }), env);
        expect(detail.status).toBe(200);
        const stored = await database.prepare('SELECT selection_json FROM outputs WHERE id = ?').bind(output.id).first<{ selection_json: string }>();
        const parsed = JSON.parse(String(stored?.selection_json ?? '{}')) as { pinMeta?: Record<string, { name: string }> };
        expect(parsed.pinMeta?.[processed.nodeKey]?.name).toBe('RAW-NAME');

        const replacementBase = (await normalizeProxies([{
            tag: 'RAW-NAME', type: 'shadowsocks', server: 'new-tag.example.com', server_port: 8443, method: 'aes-128-gcm', password: 'pw2',
        }]))[0]!;
        const replacement = { ...replacementBase, name: 'VIP-NEW' };
        await database.prepare('UPDATE sources SET nodes_json = ?, node_count = 1, snapshot_hash = ? WHERE id = ?')
            .bind(JSON.stringify([replacement]), 'tag-replacement', sourceId).run();
        const detail2 = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, { headers: { Cookie: cookie } }), env);
        const detail2Data = await detail2.json() as { stalePins: Array<{ meta: { name: string } | null; suggestions: Array<{ name: string; reason: string }> }> };
        expect(detail2Data.stalePins[0]!.meta?.name).toBe('RAW-NAME');
        expect(detail2Data.stalePins[0]!.suggestions[0]).toMatchObject({ name: 'VIP-NEW', reason: 'name_proto' });
    });
});

describe('Hangar ninth review regressions', () => {
    const link = (server: string, name: string) => `ss://YWVzLTEyOC1nY206cHdyZDE=@${server}:443#${name}`;

    it('invalidates output caches and versions when an enabled source payload changes', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodesA = await normalizeProxies([{ tag: 'NODE-A', type: 'shadowsocks', server: 'a.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1' }]);
        const nodesB = await normalizeProxies([{ tag: 'NODE-B', type: 'shadowsocks', server: 'b.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw2' }]);
        const sourceA = await insertSourceRow(database, { name: 'Payload A', nodes: nodesA });
        const sourceB = await insertSourceRow(database, { name: 'Payload B', nodes: nodesB });
        const token = randomToken('hgr_');
        const output = await createTestOutput(database, token, { sourceIds: [sourceA, sourceB], quotaMode: 'pulls', quotaLimit: 5 });
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        await database.prepare("INSERT OR REPLACE INTO output_cache_prev (output_id, cache_key, rendered_cache, cache_bytes, rendered_at) VALUES (?, 'old', 'OLD-A-B', 7, 1)")
            .bind(output.id).run();
        const changed = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: link('a2.example.com', 'NODE-A') }),
        }), env);
        expect(changed.status).toBe(200);
        const outputRow = await database.prepare('SELECT * FROM outputs WHERE id = ?').bind(output.id).first<Row>();
        expect(Number(outputRow?.version)).toBe(2);
        expect(outputRow?.cache_state).toBe('dirty');
        expect(outputRow?.rendered_cache).toBeNull();
        expect(outputRow?.cache_key).toBeNull();
        expect(await getPrevCache(database, Number(output.id))).toBeNull();
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('NODE-B');
        expect(pulled.body).not.toContain('NODE-A');
    });

    it('fences final quota consumption when a source payload changes after cache hit', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodesA = await normalizeProxies([{ tag: 'RACE-A', type: 'shadowsocks', server: 'ra.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1' }]);
        const nodesB = await normalizeProxies([{ tag: 'RACE-B', type: 'shadowsocks', server: 'rb.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw2' }]);
        const sourceA = await insertSourceRow(database, { name: 'Race payload A', nodes: nodesA });
        const sourceB = await insertSourceRow(database, { name: 'Race payload B', nodes: nodesB });
        const token = randomToken('hgr_');
        await createTestOutput(database, token, { sourceIds: [sourceA, sourceB], quotaMode: 'pulls', quotaLimit: 5 });
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        let changed = false;
        const racingDb = interceptFirst(database, 'INSERT INTO output_quota_usage', async () => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceA}`, {
                method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: link('ra2.example.com', 'RACE-A') }),
            }), env);
            expect(res.status).toBe(200);
            changed = true;
        });
        const pulled = await handleSubPull(racingDb, token, {});
        expect(changed).toBe(true);
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('RACE-B');
        expect(pulled.body).not.toContain('RACE-A');
    });

    it('rebuilds from the merged payload and enabled config in the same PUT', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const oldPayload = [link('m1.example.com', 'M1'), link('m2.example.com', 'M2'), link('m3.example.com', 'M3'), link('m4.example.com', 'M4')].join('\n');
        const newPayload = [link('m1b.example.com', 'M1'), link('m2.example.com', 'M2'), link('m3.example.com', 'M3'), link('m4.example.com', 'M4')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Merge enable payload', kind: 'self', payload: oldPayload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const templateId = await defaultTemplateId(database);
        const createdOut = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Merge enable output', format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none' }),
        }), env);
        expect(createdOut.status).toBe(201);
        const token = String(((await createdOut.json()) as { token: string }).token);
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        const merged = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 2, enabled: true, payload: newPayload }),
        }), env);
        expect(merged.status).toBe(200);
        const mergedBody = await merged.json() as { source: { status: string; content_version: number; snapshot_content_version: number; enabled: number } };
        expect(mergedBody.source).toMatchObject({ status: 'idle', content_version: 2, snapshot_content_version: 2, enabled: 1 });
        const pulled = await handleSubPull(database, token, {});
        expect(pulled.status).toBe(200);
        expect(pulled.body).toContain('m1b.example.com');
        expect(pulled.body).not.toContain('m1.example.com');
    });

    it('regenerates unverifiable legacy snapshots from current payload on re-enable', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const payload = [link('u1.example.com', 'HK-1'), link('u2.example.com', 'HK-2'), link('u3.example.com', 'HK-3'), link('u4.example.com', 'JP-EXCLUDED')].join('\n');
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Legacy no raw', kind: 'self', payload, refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        const sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const snapshot = await database.prepare('SELECT nodes_json FROM sources WHERE id = ?').bind(sourceId).first<{ nodes_json: string }>();
        await database.prepare(
            `UPDATE sources SET raw_nodes_json = NULL, nodes_json = ?, node_count = 4,
               ops_json = ?, ops_version = 1, snapshot_ops_version = 1,
               snapshot_content_version = 1, content_version = 1, enabled = 0, version = 1
             WHERE id = ?`
        ).bind(snapshot?.nodes_json ?? '[]', JSON.stringify([{ op: 'filter_include', pattern: 'HK' }]), sourceId).run();
        const enable = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: true }),
        }), env);
        expect(enable.status).toBe(200);
        const enableBody = await enable.json() as { source: { status: string; node_count: number } };
        expect(enableBody.source).toMatchObject({ status: 'idle', node_count: 3 });
        const row = await database.prepare('SELECT nodes_json FROM sources WHERE id = ?').bind(sourceId).first<{ nodes_json: string }>();
        expect(String(row?.nodes_json ?? '')).not.toContain('JP-EXCLUDED');
    });

    it('filters content-stale sources from edit candidates and node API', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodesA = await makeNodes('HK', 1);
        const nodesB = await makeNodes('JP', 1);
        const sourceA = await insertSourceRow(database, { name: 'Stale content source', nodes: nodesA });
        const sourceB = await insertSourceRow(database, { name: 'Fresh content source', nodes: nodesB });
        await database.prepare('UPDATE sources SET content_version = 2, snapshot_content_version = 1 WHERE id = ?').bind(sourceA).run();
        const output = await createTestOutput(database, randomToken('hgr_'), {
            sourceIds: [sourceA, sourceB], mode: 'pins', pins: [nodesA[0]!.nodeKey],
        });
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${Number(output.id)}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        expect(html).not.toContain(`data-source-id="${sourceA}"`);
        expect(html).toContain(`data-source-id="${sourceB}"`);
        const nodesApi = await app.fetch(new Request('http://hangar.test/admin/api/nodes', { headers: { Cookie: cookie } }), env);
        const nodesData = await nodesApi.json() as { nodes: Array<{ sourceId: number }> };
        expect(nodesData.nodes.some(node => Number(node.sourceId) === sourceA)).toBe(false);
        expect(nodesData.nodes.some(node => Number(node.sourceId) === sourceB)).toBe(true);
    });

    it('deduplicates rebind candidates by node_key before slicing to five', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const mk = async (server: string, tag = 'Dup-Node') => (await normalizeProxies([{
            tag, type: 'shadowsocks', server, server_port: 443, method: 'aes-128-gcm', password: 'pw',
        }]))[0]!;
        const oldNode = await mk('old-dedupe.example.com', 'Dup-Node');
        const shared = await mk('same.example.com', 'Dup-Node');
        const sourceOld = await insertSourceRow(database, { name: 'Dedupe old', nodes: [oldNode] });
        const sourceC1 = await insertSourceRow(database, { name: 'Dedupe C1', nodes: [shared] });
        const sourceC2 = await insertSourceRow(database, { name: 'Dedupe C2', nodes: [shared] });
        const templateId = await defaultTemplateId(database);
        const created = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Dedupe suggestions', format: 'clash', selection: { sources: [sourceOld, sourceC1, sourceC2], mode: 'pins', pins: [oldNode.nodeKey] }, policyTemplateId: templateId, quotaMode: 'none', userinfoMode: 'none' }),
        }), env);
        expect(created.status).toBe(201);
        const outputId = Number(((await created.json()) as { output: { id: number } }).output.id);
        await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceOld}`, {
            method: 'PUT', headers, body: JSON.stringify({ version: 1, enabled: false }),
        }), env);
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${outputId}`, { headers: { Cookie: cookie } }), env);
        const detailData = await detail.json() as { stalePins: Array<{ suggestions: Array<{ nodeKey: string }> }> };
        expect(detailData.stalePins[0]!.suggestions).toHaveLength(1);
        expect(detailData.stalePins[0]!.suggestions[0]!.nodeKey).toBe(shared.nodeKey);
        const edit = await app.fetch(new Request(`http://hangar.test/admin/outputs/${outputId}/edit`, { headers: { Cookie: cookie } }), env);
        const html = await edit.text();
        expect(html).toContain('seen.has(n.nodeKey)');
        const serverHtml = html.split('<script')[0]!;
        const targets = [...serverHtml.matchAll(/class="btn small ghost pin-rebind"[^>]*data-target="([^"]+)"/g)].map(match => match[1]);
        expect(targets).toEqual([shared.nodeKey]);
    });

    it('corrects an existing wrong processed-name pinMeta back to rawName', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const base = (await normalizeProxies([{ tag: 'RAW-ORIGINAL', type: 'shadowsocks', server: 'orig.example.com', server_port: 443, method: 'aes-128-gcm', password: 'pw1' }]))[0]!;
        const processed = { ...base, name: 'WRONG-PROCESSED' };
        const sourceId = await insertSourceRow(database, { name: 'Wrong meta source', nodes: [processed] });
        const output = await createTestOutput(database, randomToken('hgr_'), { sourceIds: [sourceId], mode: 'pins', pins: [processed.nodeKey] });
        const wrongSelection = { sources: [sourceId], mode: 'pins', pins: [processed.nodeKey], pinMeta: { [processed.nodeKey]: { name: 'WRONG-PROCESSED', proto: 'shadowsocks', country: 'HK', matchIndex: processed.matchIndex } } };
        await database.prepare('UPDATE outputs SET selection_json = ? WHERE id = ?').bind(JSON.stringify(wrongSelection), output.id).run();
        const detail = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${Number(output.id)}`, { headers: { Cookie: cookie } }), env);
        expect(detail.status).toBe(200);
        const stored = await database.prepare('SELECT selection_json FROM outputs WHERE id = ?').bind(output.id).first<{ selection_json: string }>();
        const parsed = JSON.parse(String(stored?.selection_json ?? '{}')) as { pinMeta?: Record<string, { name: string }> };
        expect(parsed.pinMeta?.[processed.nodeKey]?.name).toBe('RAW-ORIGINAL');
    });

    it('does not record refresh failure against a newer content version', async () => {
        await resetDb();
        const database = db();
        const env = hangarEnv();
        const cookie = await loginCookie(createHangarApp());
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        let calls = 0;
        let sourceId = 0;
        let app!: ReturnType<typeof createHangarApp>;
        const fetchText = async () => {
            calls += 1;
            if (calls === 1) return { text: link('origin.example.com', 'HK-01'), finalUrl: 'https://old.example.com/sub', status: 200 };
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}`, {
                method: 'PUT', headers, body: JSON.stringify({ version: 1, payload: 'https://new.example.com/sub' }),
            }), env);
            expect(res.status).toBe(200);
            throw new Error('boom');
        };
        app = createHangarApp({ fetchText });
        const created = await app.fetch(new Request('http://hangar.test/admin/api/sources', {
            method: 'POST', headers, body: JSON.stringify({ name: 'Failure content guard', kind: 'airport', payload: 'https://old.example.com/sub', refreshMinutes: 0 }),
        }), env);
        expect(created.status).toBe(201);
        sourceId = Number(((await created.json()) as { source: { id: number } }).source.id);
        const refresh = await app.fetch(new Request(`http://hangar.test/admin/api/sources/${sourceId}/refresh`, { method: 'POST', headers, body: '{}' }), env);
        expect([409, 502]).toContain(refresh.status);
        const row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.content_version)).toBe(2);
        expect(row?.last_status).toBe('ok');
        expect(row?.last_error).toBeNull();
        expect(Number(row?.retry_count)).toBe(0);
        expect(row?.next_retry_at).toBeNull();
        expect(row?.claim_id).toBeNull();
    });
});

describe('Hangar UI rebuild contracts', () => {
    it('exposes the rule catalog and stores an explicit normalized rule selection', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };

        const list = await (await app.fetch(new Request('http://hangar.test/admin/api/templates', { headers }), env)).json() as {
            templates: unknown[];
            catalog: { rules: Array<{ id: string }>; presets: Array<{ id: string }> };
        };
        expect(list.catalog.rules).toHaveLength(18);
        expect(list.catalog.presets.map(p => p.id)).toEqual(['minimal', 'balanced', 'comprehensive']);

        const created = await app.fetch(new Request('http://hangar.test/admin/api/templates', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Subset', selected_rules_json: ['Google', 'Youtube'] }),
        }), env);
        expect(created.status).toBe(201);
        const createdData = await created.json() as { template: { id: number; selected_rules_json: string } };
        expect(JSON.parse(createdData.template.selected_rules_json)).toEqual(['Youtube', 'Google']);

        const empty = await app.fetch(new Request('http://hangar.test/admin/api/templates', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Empty', selected_rules_json: [] }),
        }), env);
        expect(empty.status).toBe(400);

        const bogusPreset = await app.fetch(new Request('http://hangar.test/admin/api/templates', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Bogus', base_preset: 'nope' }),
        }), env);
        expect(bogusPreset.status).toBe(400);

        const sourceId = await insertSourceRow(database, { name: 'Subset source', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Subset output', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
            policyTemplateId: createdData.template.id, quotaMode: 'none', quotaPeriod: 'monthly',
            quotaLimit: null, quotaLimitBytes: null, userinfoMode: 'none', userinfoSourceId: null,
        });
        const pull = await handleSubPull(database, token, {});
        expect(pull.status).toBe(200);
        expect(pull.body).toContain('油管视频');
        expect(pull.body).not.toContain('哔哩哔哩');
    });

    it('keeps every rotated token in its 7-day 410 window, not just the latest', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Rotate source', nodes: await makeNodes('JP', 1) });
        const createRes = await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({
                name: 'Rotate output', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
                policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', userinfoMode: 'none',
            }),
        }), env);
        const created = await createRes.json() as { output: { id: number; version: number }; url: string };
        const rotate = async (version: number) => {
            const res = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}/regenerate-token`, {
                method: 'POST', headers, body: JSON.stringify({ version }),
            }), env);
            return res.json() as Promise<{ url: string; version: number }>;
        };
        const second = await rotate(created.output.version);
        const third = await rotate(second.version);
        expect((await handleSubPull(database, created.url.split('/sub/')[1]!, {})).status).toBe(410);
        expect((await handleSubPull(database, second.url.split('/sub/')[1]!, {})).status).toBe(410);
        expect((await handleSubPull(database, third.url.split('/sub/')[1]!, {})).status).toBe(200);
    });

    it('dry-run reports format-specific exported and dropped counts', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const good = await makeNodes('HK', 1);
        const legacy: NormalizedNode = {
            name: 'Legacy-001', country: 'HK', nodeKey: 'f'.repeat(64), matchIndex: 'e'.repeat(64),
            proxy: { type: 'made-up-protocol', tag: 'Legacy-001', server: 'legacy.example.com', server_port: 443 } as NormalizedNode['proxy'],
        };
        const sourceId = await insertSourceRow(database, { name: 'Dry source', nodes: [...good, legacy] });
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const dry = await app.fetch(new Request('http://hangar.test/admin/api/outputs/dry-run', {
            method: 'POST', headers,
            body: JSON.stringify({ format: 'v2ray', selection: { sources: [sourceId], mode: 'all' } }),
        }), env);
        expect(dry.status).toBe(200);
        const data = await dry.json() as { nodeCount: number; exported: number; droppedCount: number };
        expect(data).toMatchObject({ nodeCount: 2, exported: 1, droppedCount: 1 });
    });

    it('persists creation defaults via settings API and rejects invalid values', async () => {
        await resetDb();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const put = await app.fetch(new Request('http://hangar.test/admin/api/settings', {
            method: 'PUT', headers,
            body: JSON.stringify({ default_format: 'surge', default_refresh_minutes: 120 }),
        }), env);
        expect(put.status).toBe(200);
        const got = await (await app.fetch(new Request('http://hangar.test/admin/api/settings', { headers }), env)).json() as {
            settings: { default_format: string; default_refresh_minutes: number };
        };
        expect(got.settings.default_format).toBe('surge');
        expect(got.settings.default_refresh_minutes).toBe(120);
        const bad = await app.fetch(new Request('http://hangar.test/admin/api/settings', {
            method: 'PUT', headers, body: JSON.stringify({ default_format: 'nope' }),
        }), env);
        expect(bad.status).toBe(400);
    });

    it('overview health excludes refresh-failed sources and soft limit fails open on them', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        await insertSourceRow(database, { name: 'Healthy', nodes: await makeNodes('HK', 1) });
        const airportId = await insertSourceRow(database, { name: 'Failed airport', kind: 'airport', nodes: await makeNodes('JP', 1) });
        await database.prepare("UPDATE sources SET last_status = 'error', traffic_json = ?, traffic_at = 1, traffic_stale_at = NULL WHERE id = ?")
            .bind(JSON.stringify({ upload: 9999999999, download: 0, total: 1073741824, expire: 9999999999 }), airportId).run();

        const overview = await (await app.fetch(new Request('http://hangar.test/admin/api/overview', { headers }), env)).json() as {
            sources: number; healthySources: number;
        };
        expect(overview).toMatchObject({ sources: 2, healthySources: 1 });

        const nodeSourceId = await insertSourceRow(database, { name: 'Node source', nodes: await makeNodes('SG', 1) });
        const token = randomToken('hgr_');
        await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Soft limit output', format: 'clash',
            selection: { sources: [nodeSourceId, airportId], mode: 'all' },
            policyTemplateId: await defaultTemplateId(database),
            quotaMode: 'upstream', quotaPeriod: 'monthly', quotaLimit: null, quotaLimitBytes: 1024,
            userinfoMode: 'pinned', userinfoSourceId: airportId,
        });
        const pull = await handleSubPull(database, token, {});
        expect(pull.status).toBe(200);
        const row = await database.prepare('SELECT internal_reason FROM pulls ORDER BY id DESC LIMIT 1').first<{ internal_reason: string }>();
        expect(row?.internal_reason).toContain('soft_limit_fail_open:refresh_failed');
    });
});

describe('Hangar clone config and pull time filter', () => {
    it('prefills the creation wizard from a cloned output without reusing its token', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const sourceId = await insertSourceRow(database, { name: 'Clone source', nodes: await makeNodes('HK', 1) });
        const token = randomToken('hgr_');
        const original = await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Original output', format: 'singbox', selection: { sources: [sourceId], mode: 'all' },
            policyTemplateId: await defaultTemplateId(database), quotaMode: 'pulls', quotaPeriod: 'total',
            quotaLimit: 9, quotaLimitBytes: null, userinfoMode: 'none', userinfoSourceId: null,
        });
        const res = await app.fetch(new Request(`http://hangar.test/admin/outputs/new?clone=${original.id}`, { headers: { Cookie: cookie } }), env);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('Original output 副本');
        expect(html).toContain('&quot;format&quot;:&quot;singbox&quot;'.replaceAll('&quot;', '"'));
        expect(html).not.toContain(token);
    });

    it('listPulls honors the since timestamp bound', async () => {
        await resetDb();
        const database = db();
        const { listPulls } = await import('../src/hangar/store.js');
        const now = Math.floor(Date.now() / 1000);
        for (const ts of [now, now - 8 * 86400]) {
            await database.prepare('INSERT INTO pulls (output_id, ts, status) VALUES (?, ?, ?)').bind(1, ts, 'ok').run();
        }
        const hour = await listPulls(database, undefined, 100, undefined, now - 3600);
        expect(hour).toHaveLength(1);
        const week = await listPulls(database, undefined, 100, undefined, now - 7 * 86400);
        expect(week).toHaveLength(1);
        const all = await listPulls(database, undefined, 100, undefined, 0);
        expect(all).toHaveLength(2);
    });
});

describe('Astra review round 1 regressions', () => {
    it('v2ray test-pull dry-runs instead of always reporting render failure', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'V2 source', nodes: await makeNodes('HK', 1) });
        const created = await (await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'V2 out', format: 'v2ray', selection: { sources: [sourceId], mode: 'all' }, quotaMode: 'none', userinfoMode: 'none' }),
        }), env)).json() as { output: { id: number } };
        const diag = await (await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}/test-pull`, {
            method: 'POST', headers, body: '{}',
        }), env)).json() as { status: number; render: { ok: boolean; exported: number } };
        expect(diag.status).toBe(200);
        expect(diag.render).toMatchObject({ ok: true, exported: 1 });
    });

    it('dry-run rejects renders over the size limit with 413', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const longPath = '/' + 'a'.repeat(16000);
        const nodes = await normalizeProxies(Array.from({ length: 100 }, (_, i) => ({
            tag: `VL-${i}`, type: 'vless', server: 'vl.example.com', server_port: 443,
            uuid: '11111111-1111-1111-1111-111111111111', tls: { enabled: true },
            transport: { type: 'ws', path: longPath },
        })));
        const sourceId = await insertSourceRow(database, { name: 'Big source', nodes });
        const res = await app.fetch(new Request('http://hangar.test/admin/api/outputs/dry-run', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database) }),
        }), env);
        expect(res.status).toBe(413);
    });

    it('keyword filter splits on commas as any-match, shared by server and dry-run', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = [...await makeNodes('HK', 1), ...await makeNodes('JP', 1)];
        const sourceId = await insertSourceRow(database, { name: 'Kw source', nodes });
        const res = await app.fetch(new Request('http://hangar.test/admin/api/outputs/dry-run', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ format: 'clash', selection: { sources: [sourceId], mode: 'filter', keyword: 'HK,JP' }, policyTemplateId: await defaultTemplateId(database) }),
        }), env);
        const data = await res.json() as { nodeCount: number };
        expect(data.nodeCount).toBe(2);
    });

    it('stats do not false-drop Surge nodes whose names contain separators, and drop unknown protocols', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const comma = await normalizeProxies([{ tag: 'HK,01', type: 'shadowsocks', server: 'hk.example.com', server_port: 8388, method: 'aes-128-gcm', password: 'pw' }]);
        const legacy: NormalizedNode = {
            name: 'Legacy-001', country: 'HK', nodeKey: 'f'.repeat(64), matchIndex: 'e'.repeat(64),
            proxy: { type: 'made-up-protocol', tag: 'Legacy-001', server: 'legacy.example.com', server_port: 443 } as NormalizedNode['proxy'],
        };
        const sourceId = await insertSourceRow(database, { name: 'Stats source', nodes: [...comma, legacy] });
        const dry = async (format: string) => (await (await app.fetch(new Request('http://hangar.test/admin/api/outputs/dry-run', {
            method: 'POST', headers,
            body: JSON.stringify({ format, selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database) }),
        }), env)).json()) as { exported: number; dropped: Array<{ name: string }> };
        const surge = await dry('surge');
        expect(surge.exported).toBe(1);
        expect(surge.dropped.map(d => d.name)).toEqual(['Legacy-001']);
        const clash = await dry('clash');
        expect(clash.exported).toBe(1);
        expect(clash.dropped.map(d => d.name)).toEqual(['Legacy-001']);
    });

    it('shadowsocks obfs plugin exports as valid SIP002', async () => {
        const { proxyToShareLink } = await import('../src/hangar/v2rayLinks.js');
        const link = proxyToShareLink({
            type: 'shadowsocks', tag: 'SS-obfs', server: '1.2.3.4', server_port: 8388,
            method: 'aes-128-gcm', password: 'pw', plugin: 'obfs', plugin_opts: { mode: 'http', host: 'a.com' },
        } as never);
        expect(link).toContain('plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Da.com');
    });

    it('a losing template update does not clear output caches', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Cas source', nodes: await makeNodes('HK', 1) });
        const tplRes = await app.fetch(new Request('http://hangar.test/admin/api/templates', {
            method: 'POST', headers, body: JSON.stringify({ name: 'CasTpl' }),
        }), env);
        const tpl = (await tplRes.json() as { template: { id: number; version: number } }).template;
        const token = randomToken('hgr_');
        await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Cas out', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
            policyTemplateId: tpl.id, quotaMode: 'none', quotaPeriod: 'monthly',
            quotaLimit: null, quotaLimitBytes: null, userinfoMode: 'none', userinfoSourceId: null,
        });
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        const body = { name: 'CasTpl', version: tpl.version, base_preset: 'balanced', custom_rules_json: JSON.stringify([{ name: 'G1', domain_suffix: ['example.com'] }]) };
        const put1 = await app.fetch(new Request(`http://hangar.test/admin/api/templates/${tpl.id}`, { method: 'PUT', headers, body: JSON.stringify(body) }), env);
        expect(put1.status).toBe(200);
        expect((await handleSubPull(database, token, {})).status).toBe(200);
        const before = await database.prepare('SELECT rendered_cache, cache_state FROM outputs LIMIT 1').first<{ rendered_cache: string | null; cache_state: string }>();
        expect(before?.cache_state).toBe('clean');
        const put2 = await app.fetch(new Request(`http://hangar.test/admin/api/templates/${tpl.id}`, { method: 'PUT', headers, body: JSON.stringify(body) }), env);
        expect(put2.status).toBe(409);
        const after = await database.prepare('SELECT rendered_cache, cache_state FROM outputs LIMIT 1').first<{ rendered_cache: string | null; cache_state: string }>();
        expect(after?.rendered_cache).toBe(before?.rendered_cache);
        expect(after?.cache_state).toBe('clean');
    });

    it('first rotation after upgrade preserves the legacy prev token window', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const sourceId = await insertSourceRow(database, { name: 'Legacy source', nodes: await makeNodes('HK', 1) });
        const created = await (await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Legacy out', format: 'clash', selection: { sources: [sourceId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', userinfoMode: 'none' }),
        }), env)).json() as { output: { id: number; version: number }; url: string };
        const rotate = async (version: number) => (await (await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}/regenerate-token`, {
            method: 'POST', headers, body: JSON.stringify({ version }),
        }), env)).json()) as { url: string; version: number };
        const second = await rotate(created.output.version);
        await database.prepare('DELETE FROM output_token_history').run();
        await rotate(second.version);
        expect((await handleSubPull(database, created.url.split('/sub/')[1]!, {})).status).toBe(410);
    });

    it('settings zero refresh is preserved into the sources page and deleting the default template clears the setting', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const put = await app.fetch(new Request('http://hangar.test/admin/api/settings', {
            method: 'PUT', headers, body: JSON.stringify({ default_refresh_minutes: 0 }),
        }), env);
        expect(put.status).toBe(200);
        const page = await (await app.fetch(new Request('http://hangar.test/admin/sources', { headers: { Cookie: cookie } }), env)).text();
        expect(page).toContain('const defMin=0');
        const tpl = await createTemplate(database, { name: 'SettingTpl', is_default: false });
        await app.fetch(new Request('http://hangar.test/admin/api/settings', {
            method: 'PUT', headers, body: JSON.stringify({ default_template_id: tpl.id }),
        }), env);
        const del = await app.fetch(new Request(`http://hangar.test/admin/api/templates/${tpl.id}`, { method: 'DELETE', headers: { Cookie: cookie } }), env);
        expect(del.status).toBe(200);
        const settings = await (await app.fetch(new Request('http://hangar.test/admin/api/settings', { headers }), env)).json() as { settings: { default_template_id: number | null } };
        expect(settings.settings.default_template_id).toBeNull();
    });

    it('edit page renders the bound userinfo airport as selected', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodeSourceId = await insertSourceRow(database, { name: 'Bind nodes', nodes: await makeNodes('HK', 1) });
        const airportA = await insertSourceRow(database, { name: 'Airport A', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const airportB = await insertSourceRow(database, { name: 'Airport B', kind: 'airport', nodes: await makeNodes('SG', 1) });
        const token = randomToken('hgr_');
        await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Bound out', format: 'clash', selection: { sources: [nodeSourceId, airportA, airportB], mode: 'all' },
            policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', quotaPeriod: 'monthly',
            quotaLimit: null, quotaLimitBytes: null, userinfoMode: 'pinned', userinfoSourceId: airportB,
        });
        const outRow = await database.prepare('SELECT id FROM outputs LIMIT 1').first<{ id: number }>();
        const html = await (await app.fetch(new Request(`http://hangar.test/admin/outputs/${outRow!.id}/edit`, { headers: { Cookie: cookie } }), env)).text();
        expect(html).toContain(`value="${airportB}" selected`);
    });
});

describe('Astra review round 2 regressions', () => {
    it('unknown protocols are excluded from rendered clash/singbox text, not just stats', async () => {
        await resetDb();
        const good = await makeNodes('HK', 1);
        const legacy: NormalizedNode = {
            name: 'Legacy-001', country: 'HK', nodeKey: 'f'.repeat(64), matchIndex: 'e'.repeat(64),
            proxy: { type: 'made-up-protocol', tag: 'Legacy-001', server: 'legacy.example.com', server_port: 443 } as NormalizedNode['proxy'],
        };
        const template = { base_preset: 'balanced', selected_rules_json: null, group_by_country: true, auto_select: true, custom_rules_json: '[]' };
        for (const format of ['clash', 'singbox'] as const) {
            const { renderWithStats } = await import('../src/hangar/render.js');
            const stats = await renderWithStats([...good, legacy], template, format);
            expect(stats.text).not.toContain('made-up-protocol');
            expect(stats.text).not.toContain('Legacy-001');
            expect(stats.exported).toBe(1);
            expect(stats.dropped.map(d => d.name)).toEqual(['Legacy-001']);
        }
    });

    it('plugin values with separators round-trip through export and reparse', async () => {
        const { proxyToShareLink } = await import('../src/hangar/v2rayLinks.js');
        const { parseSubscriptionText } = await import('../src/hangar/refresh.js');
        const link = proxyToShareLink({
            type: 'shadowsocks', tag: 'SS-obfs', server: '1.2.3.4', server_port: 8388,
            method: 'aes-128-gcm', password: 'pw', plugin: 'obfs', plugin_opts: { mode: 'http', host: 'a;b.com' },
        } as never);
        expect(link).toBeTruthy();
        const proxies = await parseSubscriptionText(link!);
        const ss = proxies.find(p => p.type === 'shadowsocks');
        expect(ss?.plugin).toBe('obfs');
        expect((ss?.plugin_opts as Record<string, unknown>)?.host).toBe('a;b.com');
    });

    it('source detail escapes inline JSON against script breakout', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const evil = 'X</script><script>window.__xss=42</script>';
        const sourceId = await insertSourceRow(database, { name: evil, nodes: await makeNodes('HK', 1) });
        const html = await (await app.fetch(new Request(`http://hangar.test/admin/sources/${sourceId}`, { headers: { Cookie: cookie } }), env)).text();
        expect(html).not.toContain('<script>window.__xss=42');
        expect(html).toContain('\\u003c');
    });

    it('update preserves an unchanged binding to a since-disabled airport', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodeSourceId = await insertSourceRow(database, { name: 'GF nodes', nodes: await makeNodes('HK', 1) });
        const airportId = await insertSourceRow(database, { name: 'GF airport', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const created = await (await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'GF out', format: 'clash', selection: { sources: [nodeSourceId, airportId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env)).json() as { output: { id: number; version: number } };
        await database.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').bind(airportId).run();
        const put = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version: created.output.version, name: 'GF out renamed', userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env);
        expect(put.status).toBe(200);
        const saved = await (await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, { headers }), env)).json() as { output: { name: string; userinfo_source_id: number } };
        expect(saved.output.name).toBe('GF out renamed');
        expect(Number(saved.output.userinfo_source_id)).toBe(airportId);
    });
});

describe('Astra review round 3 regressions', () => {
    it('v2ray-plugin boolean false options are omitted instead of exported as strings', async () => {
        const { proxyToShareLink } = await import('../src/hangar/v2rayLinks.js');
        const { parseSubscriptionText } = await import('../src/hangar/refresh.js');
        const link = proxyToShareLink({
            type: 'shadowsocks', tag: 'SS-vp', server: '1.2.3.4', server_port: 8389,
            method: 'aes-128-gcm', password: 'pw', plugin: 'v2ray-plugin',
            plugin_opts: { mode: 'websocket', host: 'a.com', path: '/ws', tls: false, mux: false },
        } as never);
        expect(link).toBeTruthy();
        expect(link).not.toContain('tls%3Dfalse');
        expect(link).not.toContain('mux%3Dfalse');
        const proxies = await parseSubscriptionText(link!);
        const ss = proxies.find(p => p.type === 'shadowsocks');
        const opts = (ss?.plugin_opts ?? {}) as Record<string, unknown>;
        expect(opts.host).toBe('a.com');
        expect(opts.tls).toBeUndefined();
        expect(opts.mux).toBe('0');
    });

    it('edit page embeds node JSON literally when names contain dollar patterns', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const nodes = (await makeNodes('HK', 1)).map(n => ({ ...n, name: 'HK $& $$ X' }));
        const sourceId = await insertSourceRow(database, { name: 'Dollar source', nodes });
        const token = randomToken('hgr_');
        const output = await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Dollar out', format: 'clash', selection: { sources: [sourceId], mode: 'all' },
            policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', quotaPeriod: 'monthly',
            quotaLimit: null, quotaLimitBytes: null, userinfoMode: 'none', userinfoSourceId: null,
        });
        const html = await (await app.fetch(new Request(`http://hangar.test/admin/outputs/${output.id}/edit`, { headers: { Cookie: cookie } }), env)).text();
        expect(html).not.toContain('HK __EDIT_NODES__ X');
        expect(html).not.toContain('HK $ X');
        expect(html).toContain('$&');
    });

    it('newly enabling upstream soft limit on a disabled bound airport is rejected', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodeSourceId = await insertSourceRow(database, { name: 'Up nodes', nodes: await makeNodes('HK', 1) });
        const airportId = await insertSourceRow(database, { name: 'Up airport', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const created = await (await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Up out', format: 'clash', selection: { sources: [nodeSourceId, airportId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database), quotaMode: 'none', userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env)).json() as { output: { id: number; version: number } };
        await database.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').bind(airportId).run();
        const put = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version: created.output.version, quotaMode: 'upstream', quotaLimitBytes: 1073741824, userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env);
        expect(put.status).toBe(400);
    });
});

describe('Astra/Antigravity round 4 regressions', () => {
    it('v2ray-plugin mux=false exports as mux=0, other false flags omitted', async () => {
        const { proxyToShareLink } = await import('../src/hangar/v2rayLinks.js');
        const link = proxyToShareLink({
            type: 'shadowsocks', tag: 'SS-vp', server: '1.2.3.4', server_port: 8389,
            method: 'aes-128-gcm', password: 'pw', plugin: 'v2ray-plugin',
            plugin_opts: { mode: 'websocket', host: 'a.com', tls: false, mux: false },
        } as never);
        expect(link).toContain('mux%3D0');
        expect(link).not.toContain('tls%3Dfalse');
        expect(link).not.toContain('mux%3Dfalse');
    });

    it('sing-box stats drop types the builder cannot emit validly (shadowtls/wireguard/https)', async () => {
        const { renderWithStats } = await import('../src/hangar/render.js');
        const mk = (type: string, tag: string): NormalizedNode => ({
            name: tag, country: 'HK', nodeKey: tag.repeat(8), matchIndex: tag.repeat(8),
            proxy: { type, tag, server: 'x.example.com', server_port: 443 } as NormalizedNode['proxy'],
        });
        const template = { base_preset: 'balanced', selected_rules_json: null, group_by_country: true, auto_select: true, custom_rules_json: '[]' };
        const nodes = [...await makeNodes('HK', 1), mk('shadowtls', 'ST-1'), mk('wireguard', 'WG-1'), mk('https', 'HS-1')];
        const stats = await renderWithStats(nodes, template, 'singbox');
        expect(stats.exported).toBe(1);
        expect(stats.dropped.map(d => d.name).sort()).toEqual(['HS-1', 'ST-1', 'WG-1']);
        expect(stats.text).not.toContain('WG-1');
    });

    it('closing upstream soft limit with a disabled bound airport is not blocked', async () => {
        await resetDb();
        const database = db();
        const app = createHangarApp();
        const env = hangarEnv();
        const cookie = await loginCookie(app);
        const headers = { 'Content-Type': 'application/json', Cookie: cookie };
        const nodeSourceId = await insertSourceRow(database, { name: 'Down nodes', nodes: await makeNodes('HK', 1) });
        const airportId = await insertSourceRow(database, { name: 'Down airport', kind: 'airport', nodes: await makeNodes('JP', 1) });
        const created = await (await app.fetch(new Request('http://hangar.test/admin/api/outputs', {
            method: 'POST', headers,
            body: JSON.stringify({ name: 'Down out', format: 'clash', selection: { sources: [nodeSourceId, airportId], mode: 'all' }, policyTemplateId: await defaultTemplateId(database), quotaMode: 'upstream', quotaLimitBytes: 1073741824, userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env)).json() as { output: { id: number; version: number } };
        await database.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').bind(airportId).run();
        const put = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${created.output.id}`, {
            method: 'PUT', headers,
            body: JSON.stringify({ version: created.output.version, quotaMode: 'none', quotaLimitBytes: null, userinfoMode: 'pinned', userinfoSourceId: airportId }),
        }), env);
        expect(put.status).toBe(200);
    });
});

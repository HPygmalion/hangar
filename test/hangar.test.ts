import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { CryptoBox, sha256Hex, timingSafeEqual } from '../src/hangar/crypto.js';
import { applyOperators } from '../src/hangar/operators.js';
import { normalizeProxies } from '../src/hangar/intake.js';
import { assertSafeUrl, SafeFetchError, safeFetchText } from '../src/hangar/safeFetch.js';
import { renderFromNodesAndTemplate } from '../src/hangar/render.js';
import { createHangarApp, applyHangarMigrations, deriveOutputStatus } from '../src/hangar/app.js';
import {
    claimRenderAndRotatePrev, createOutput, createTemplate, getPrevCache, listSources, quotaCount,
    tryConsumeQuota, updateOutputRenderCas, updateTemplate, type Row,
} from '../src/hangar/store.js';
import { handleSubPull } from '../src/hangar/gateway.js';
import { randomToken } from '../src/hangar/crypto.js';
import type { D1DatabaseLike, D1PreparedStatement, HangarEnv, NormalizedNode } from '../src/hangar/types.js';

const TEST_ENV: HangarEnv = {
    ADMIN_PASSWORD: 'test-admin-<MASKED_SECRET_001>-only',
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

async function createTestOutput(database: D1DatabaseLike, token: string, input: {
    sourceIds: number[];
    mode?: string;
    pins?: string[];
    format?: string;
    policyTemplateId?: number | null;
    quotaMode?: string;
    quotaLimit?: number | null;
    userinfoMode?: string;
    userinfoSourceId?: number | null;
}): Promise<Row> {
    const policyTemplateId = input.policyTemplateId === undefined ? await defaultTemplateId(database) : input.policyTemplateId;
    const selection: Record<string, unknown> = { sources: input.sourceIds, mode: input.mode ?? 'all' };
    if (input.pins) selection.pins = input.pins;
    return createOutput(database, await sha256Hex(token), token.slice(-4), {
        name: 'Test output',
        format: input.format ?? 'clash',
        selection,
        policyTemplateId,
        quotaMode: input.quotaMode ?? 'none',
        quotaPeriod: 'monthly',
        quotaLimit: input.quotaLimit ?? null,
        quotaLimitBytes: null,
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
        assertScriptsCompile(await detail.text(), '/admin/sources/:id');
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
        assertScriptsCompile(editHtml, '/admin/outputs/:id/edit');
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
            return res.json() as Promise<{ token: string; url: string; output: { id: number } }>;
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
        const regenRes = await app.fetch(new Request(`http://hangar.test/admin/api/outputs/${clashOut.output.id}/regenerate-token`, { method: 'POST', headers, body: '{}' }), env);
        expect(regenRes.status).toBe(200);
        const rotated = await handleSubPull(db(), clashOut.token, {});
        expect(rotated.status).toBe(410);
    });

    it('quota consumption is atomic under concurrency (no oversell)', async () => {
        await resetDb();
        const database = db();
        const token = randomToken('hgr_');
        const output = await createOutput(database, await sha256Hex(token), token.slice(-4), {
            name: 'Race', format: 'clash', selection: { sources: [1], mode: 'all' }, policyTemplateId: 1,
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
        expect(updatedA).not.toBeNull();
        expect(updatedB).not.toBeNull();
        defaults = await database.prepare('SELECT id FROM policy_templates WHERE is_default = 1').all<{ id: number }>();
        expect(defaults.results).toHaveLength(1);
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

        expect(await claimRenderAndRotatePrev(database, outputId, 1, 0, now, 'new-key')).toBe(1);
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
        expect(Number(row?.render_seq)).toBe(0);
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
        expect(Number(row?.render_seq)).toBe(0);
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
        expect(Number(row?.render_seq)).toBe(0);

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
        expect((await rename({ name: 'Renamed', refreshMinutes: 60, enabled: true })).status).toBe(200);
        let row = await database.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceId).first<Row>();
        expect(Number(row?.next_due_at)).toBe(future);
        expect((await rename({ refreshMinutes: 120 })).status).toBe(200);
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
            body: JSON.stringify({ operators: [] }),
        }), env);
        expect(blockedOps.status).toBe(409);

        const autoAt = Math.floor(new Date(2026, 5, 1, 5, 10, 0).getTime() / 1000);
        const manualAt = Math.floor(new Date(2026, 5, 1, 7, 10, 0).getTime() / 1000);
        await insertSourceRow(database, { name: 'Auto schedule', refreshMinutes: 60, nextDueAt: autoAt, lastFetchAt: autoAt });
        await insertSourceRow(database, { name: 'Manual schedule', refreshMinutes: 0, nextDueAt: manualAt, lastFetchAt: manualAt });
        const sourcesPage = await app.fetch(new Request('http://hangar.test/admin/sources', { headers: { Cookie: cookie } }), env);
        const sourcesHtml = await sourcesPage.text();
        const hourTag = (hour: number) => sourcesHtml.match(new RegExp(`<span[^>]*title="${hour}:00"[^>]*>`))?.[0] ?? '';
        expect(hourTag(5)).toContain('#2A3137');
        expect(hourTag(7)).not.toContain('#2A3137');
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
});

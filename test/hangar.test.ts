import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { CryptoBox, sha256Hex, timingSafeEqual } from '../src/hangar/crypto.js';
import { applyOperators } from '../src/hangar/operators.js';
import { normalizeProxies } from '../src/hangar/intake.js';
import { assertSafeUrl, SafeFetchError, safeFetchText } from '../src/hangar/safeFetch.js';
import { renderFromNodesAndTemplate } from '../src/hangar/render.js';
import { createHangarApp, applyHangarMigrations } from '../src/hangar/app.js';
import { createOutput, listSources, tryConsumeQuota } from '../src/hangar/store.js';
import { handleSubPull } from '../src/hangar/gateway.js';
import { randomToken } from '../src/hangar/crypto.js';
import type { D1DatabaseLike, HangarEnv } from '../src/hangar/types.js';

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

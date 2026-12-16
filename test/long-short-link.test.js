import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app/createApp.jsx';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';
import { decodeBase64 } from '../src/utils.js';

const origin = 'https://example.org';
const proxy = 'ss://YWVzLTEyOC1nY206cGFzcw@example.com:443#ShortLink';

describe('Short links larger than the Cloudflare URL limit', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([
        ['b', 'singbox', 'application/json'],
        ['c', 'clash', 'text/yaml'],
        ['s', 'surge', 'text/plain'],
        ['x', 'xray', 'text/plain']
    ])('converts /%s/:code without a client redirect', async (prefix, format, contentType) => {
        const app = createApp({ kv: new MemoryKVAdapter() });
        const config = Array.from({ length: 300 }, (_, i) => proxy.replace('example.com', `node${i}.example.com`) + i).join('\n');
        const url = origin + '/' + format + '?' + new URLSearchParams({ config, lang: 'en-US' });
        expect(new TextEncoder().encode(url).length).toBeGreaterThan(16 * 1024);
        const saved = await app.request(origin + '/shorten-v2', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });
        expect(saved.status).toBe(200);
        const short = origin + '/' + prefix + '/' + await saved.text();
        const res = await app.request(short, { headers: { 'User-Agent': 'sing-box/1.11.4' } });
        expect(res.status).toBe(200);
        expect(res.headers.get('location')).toBeNull();
        expect(res.headers.get('content-type')).toContain(contentType);
        const body = await res.text();
        if (prefix === 'x') {
            expect(decodeBase64(body)).toBe(config);
        } else {
            expect(body).toContain('ShortLink299');
        }
        if (prefix === 'b') expect(JSON.parse(body).dns.servers[0]).toHaveProperty('address');
        if (prefix === 's') expect(body).toContain('#!MANAGED-CONFIG ' + short + ' ');
    });

    it('preserves stored query parameters, userinfo and missing-code responses', async () => {
        const kv = new MemoryKVAdapter();
        const app = createApp({ kv });
        const remote = 'https://provider.example.org/list?token=abc%2Bxyz&extra=1';
        await kv.put('existing', '?' + new URLSearchParams({ config: remote, ua: 'savedUA' }));
        const fetcher = vi.fn(async () => new Response(proxy, {
            headers: { 'subscription-userinfo': 'upload=123; download=456' }
        }));
        vi.stubGlobal('fetch', fetcher);
        const res = await app.request(origin + '/x/existing?config=ignored');
        expect(res.status).toBe(200);
        expect(fetcher).toHaveBeenCalledWith(remote, expect.objectContaining({
            headers: { 'User-Agent': 'savedUA' }
        }));
        expect(res.headers.get('subscription-userinfo')).toBe('upload=123; download=456');
        expect(decodeBase64(await res.text())).toBe(proxy);
        expect((await app.request(origin + '/x/missing')).status).toBe(404);
    });
});

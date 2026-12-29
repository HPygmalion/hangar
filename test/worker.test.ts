import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../src/worker.js';

function executionContext() {
    return {
        waitUntil() {},
        passThroughOnException() {},
    };
}

describe('Worker entry', () => {
    it('serves Hangar HTML', async () => {
        const res = await worker.fetch(new Request('http://localhost/'), env as never, executionContext() as never);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(await res.text()).toContain('Hangar');
    });

    it('returns 404 for unknown paths', async () => {
        const res = await worker.fetch(new Request('http://localhost/unknown-path'), env as never, executionContext() as never);
        expect(res.status).toBe(404);
    });
});

import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadCreateApp } from '../api/loadCreateApp.js';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';

const compiledBundle = fileURLToPath(new URL('../dist/vercel/createApp.js', import.meta.url));
const backupBundle = `${compiledBundle}.fallback-test-${process.pid}`;
const movedBundle = existsSync(compiledBundle);
if (movedBundle) renameSync(compiledBundle, backupBundle);

try {
    const createApp = await loadCreateApp();
    const app = createApp({
        kv: new MemoryKVAdapter(),
        assetFetcher: null,
        logger: console,
        config: { configTtlSeconds: 60, shortLinkTtlSeconds: null }
    });

    const response = await app.request('http://localhost/');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<title>Sublink Worker/);
} finally {
    if (movedBundle && existsSync(backupBundle)) {
        renameSync(backupBundle, compiledBundle);
    }
}

console.log('Vercel source fallback: 200 OK');

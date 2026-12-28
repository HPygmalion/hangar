// Usage: tsx scripts/check-mihomo-country.ts /path/to/mihomo
// Syntax validation (-t) cannot tell us which provider members actually survive.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import yaml from 'js-yaml';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';

const binary = process.argv[2];
assert(binary, 'Pass the path to the Mihomo binary');
const jp = ['JP节点01', '节点jp专线', '🇯🇵 01', '日本节点', 'jp-01'];
const us = ['US节点', '🇺🇸 03'];
const names = [...jp, ...us, '🇭🇰 01', 'VJP123', 'JP_1', 'plus-node'];
const provider = yaml.dump({ proxies: names.map((name, i) => ({
    name, type: 'ss', server: '127.0.0.1', port: 20000 + i, cipher: 'aes-128-gcm', password: 'test'
})) });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(provider);
const builder = new ClashConfigBuilder('https://example.invalid/sub', [], [], null, 'en-US', 'mihomo', true);
const config = yaml.load(await builder.build().finally(() => { globalThis.fetch = realFetch; }));

// Keep the generated use/filter pairs but replace network access with a local fixture.
const groups = config['proxy-groups'].filter(g => g.filter && g.use)
    .map(g => ({ ...g, url: 'http://127.0.0.1:1/test', lazy: true }));
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const controller = '127.0.0.1:' + (socket.address() as AddressInfo).port;
socket.close();
const secret = randomUUID();
const dir = mkdtempSync(join(tmpdir(), 'mihomo-country-'));
let child;
try {
    writeFileSync(join(dir, 'provider.yaml'), provider);
    writeFileSync(join(dir, 'config.yaml'), yaml.dump({
        'external-controller': controller, secret,
        'proxy-providers': { [Object.keys(config['proxy-providers'])[0]]: { type: 'file', path: './provider.yaml' } },
        'proxy-groups': groups
    }));
    child = spawn(binary, ['-d', dir], { stdio: 'inherit', timeout: 12000 });
    await once(child, 'spawn');
    let proxies;
    for (let i = 0; i < 40 && child.exitCode === null; i++) {
        await wait(100);
        const res = await fetch('http://' + controller + '/proxies', {
            headers: { Authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(500), redirect: 'error'
        }).catch(() => null);
        if (!res?.ok) continue;
        proxies = (await res.json()).proxies;
        if (proxies?.['🇯🇵 Japan']?.all?.includes('jp-01')) break;
    }
    assert.deepEqual(proxies?.['🇯🇵 Japan']?.all, jp);
    assert.deepEqual(proxies?.['🇺🇸 United States']?.all, us);
    assert.deepEqual(proxies?.['🇭🇰 Hong Kong']?.all, ['🇭🇰 01']);
    console.log('Mihomo provider filters OK: JP=5 US=2 HK=1');
} finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
        const exited = once(child, 'exit');
        child.kill();
        const timeout = setTimeout(() => child.kill('SIGKILL'), 2000);
        await exited;
        clearTimeout(timeout);
    }
    rmSync(dir, { recursive: true, force: true });
}

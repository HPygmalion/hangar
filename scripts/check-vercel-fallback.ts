import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const loaderSourcePath = join(rootDir, 'api', 'loadCreateApp.ts');
const compiledLoaderPath = join(rootDir, 'api', `.fallback-test-loader-${process.pid}.mjs`);
const childPath = join(tmpdir(), `sublink-vercel-fallback-${process.pid}.mjs`);
const compiledBundle = join(rootDir, 'dist', 'vercel', 'createApp.js');
const backupBundle = `${compiledBundle}.fallback-test-${process.pid}`;
const movedBundle = existsSync(compiledBundle);
if (movedBundle) renameSync(compiledBundle, backupBundle);

try {
    const { code } = await transform(readFileSync(loaderSourcePath, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node18',
        sourcefile: loaderSourcePath
    });
    writeFileSync(compiledLoaderPath, code);

    const childCode = `
import assert from 'node:assert/strict';
const { loadCreateApp } = await import(${JSON.stringify(pathToFileURL(compiledLoaderPath).href)});
const createApp = await loadCreateApp();
const app = createApp({
    kv: null,
    assetFetcher: null,
    logger: console,
    config: { configTtlSeconds: 60, shortLinkTtlSeconds: null }
});
const config = 'ss://YWVzLTEyOC1nY206dGVzdA@example.com:443#HK-Node';
const response = await app.request('http://localhost/clash?config=' + encodeURIComponent(config));
assert.equal(response.status, 200);
assert.match(await response.text(), /proxies:/);
console.log('Vercel source fallback conversion: 200 OK');
`;
    writeFileSync(childPath, childCode);

    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawnSync(process.execPath, [childPath], {
        cwd: rootDir,
        env,
        encoding: 'utf8'
    });
    if (child.stdout) process.stdout.write(child.stdout);
    if (child.stderr) process.stderr.write(child.stderr);
    assert.equal(child.status, 0, `fallback child exited with ${child.status}`);
} finally {
    if (existsSync(compiledLoaderPath)) unlinkSync(compiledLoaderPath);
    if (existsSync(childPath)) unlinkSync(childPath);
    if (movedBundle && existsSync(backupBundle)) {
        renameSync(backupBundle, compiledBundle);
    }
}

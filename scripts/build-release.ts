import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { MIGRATION_SQL } from '../src/hangar/schema.js';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'dist', 'release');
const MIGRATIONS_DIR = path.join(ROOT, 'migrations');
const THIRD_PARTY_NOTICES = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(path.join(OUT_DIR, 'migrations'), { recursive: true });

// 1. Build zero-ASSETS single-file Worker bundle for Dashboard manual upload.
const faviconSvg = readFileSync(path.join(ROOT, 'public', 'favicon.svg'), 'utf8');
const iconSvg = readFileSync(path.join(ROOT, 'public', 'hangar-icon.svg'), 'utf8');
const qrcodeJs = readFileSync(path.join(ROOT, 'public', 'hangar-qrcode.js'), 'utf8');

const entrySource = `
import worker from ${JSON.stringify(path.join(ROOT, 'src', 'worker.ts'))};

const EMBEDDED_ASSETS = new Map([
    ['/favicon.svg', { body: ${JSON.stringify(faviconSvg)}, type: 'image/svg+xml; charset=utf-8' }],
    ['/hangar-icon.svg', { body: ${JSON.stringify(iconSvg)}, type: 'image/svg+xml; charset=utf-8' }],
    ['/hangar-qrcode.js', { body: ${JSON.stringify(qrcodeJs)}, type: 'application/javascript; charset=utf-8' }],
]);

export default {
    fetch(request, env, ctx) {
        if (request.method === 'GET' || request.method === 'HEAD') {
            const pathname = new URL(request.url).pathname;
            const asset = EMBEDDED_ASSETS.get(pathname);
            if (asset) {
                return new Response(request.method === 'HEAD' ? null : asset.body, {
                    headers: {
                        'content-type': asset.type,
                        'cache-control': 'public, max-age=86400',
                    },
                });
            }
        }
        return worker.fetch(request, env, ctx);
    },
    scheduled(event, env, ctx) {
        return worker.scheduled(event, env, ctx);
    },
};
`;

await build({
    stdin: {
        contents: entrySource,
        resolveDir: ROOT,
        sourcefile: 'standalone-entry.ts',
        loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    minify: true,
    outfile: path.join(OUT_DIR, 'worker.js'),
    logLevel: 'warning',
});

// Embed third-party license notices in the standalone production bundle.
const workerPath = path.join(OUT_DIR, 'worker.js');
const noticeText = readFileSync(THIRD_PARTY_NOTICES, 'utf8').replace(/\*\//g, '* /');
writeFileSync(workerPath, `/*!\n${noticeText}\n*/\n${readFileSync(workerPath, 'utf8')}`, 'utf8');
copyFileSync(THIRD_PARTY_NOTICES, path.join(OUT_DIR, 'THIRD_PARTY_NOTICES.md'));

// 2. Build bootstrap.sql from canonical schema + seed templates + d1_migrations records.
const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter(name => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

for (const name of migrationFiles) {
    copyFileSync(path.join(MIGRATIONS_DIR, name), path.join(OUT_DIR, 'migrations', name));
}

const seedSql = readFileSync(path.join(MIGRATIONS_DIR, '0002_seed_templates.sql'), 'utf8').trim();
const d1MigrationsSql = [
    'CREATE TABLE IF NOT EXISTS d1_migrations (',
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  name TEXT UNIQUE,',
    '  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL',
    ');',
    ...migrationFiles.map(name => `INSERT OR IGNORE INTO d1_migrations (name) VALUES ('${name.replace(/'/g, "''")}');`),
].join('\n');

const bootstrapSql = [
    '-- Hangar fresh-install bootstrap SQL (single-file Dashboard deployment).',
    '-- Do NOT run this against an already-initialized database; use incremental migrations/*.sql instead.',
    MIGRATION_SQL.trim(),
    '',
    '-- Default policy templates',
    seedSql,
    '',
    '-- Align Wrangler d1_migrations tracking table so switching to CLI/Agent/Workers Builds skips applied files',
    d1MigrationsSql,
    '',
].join('\n');

writeFileSync(path.join(OUT_DIR, 'bootstrap.sql'), bootstrapSql, 'utf8');
writeFileSync(path.join(OUT_DIR, 'migrations.txt'), migrationFiles.join('\n') + '\n', 'utf8');

// 3. Emit SHA256SUMS for release verification.
const sumTargets = [
    'worker.js',
    'bootstrap.sql',
    'migrations.txt',
    'THIRD_PARTY_NOTICES.md',
    ...migrationFiles.map(name => `migrations/${name}`),
];
const sums = sumTargets.map(rel => {
    const hash = createHash('sha256').update(readFileSync(path.join(OUT_DIR, rel))).digest('hex');
    return `${hash}  ${rel}`;
}).join('\n') + '\n';
writeFileSync(path.join(OUT_DIR, 'SHA256SUMS'), sums, 'utf8');

console.log(`Built release artifacts in ${path.relative(ROOT, OUT_DIR)} (${migrationFiles.length} migrations).`);

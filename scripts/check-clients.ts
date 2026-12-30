import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { normalizeProxies } from '../src/hangar/intake.js';
import { parseSubscriptionText } from '../src/hangar/refresh.js';
import { renderFromNodesAndTemplate, type RenderTemplate } from '../src/hangar/render.js';

const fixtures = fileURLToPath(new URL('../test/fixtures/client-compat/', import.meta.url));
const variants: Array<[string, RenderTemplate]> = [
    ['minimal', { base_preset: 'minimal', group_by_country: true, auto_select: true, custom_rules_json: '[]' }],
    ['comprehensive', { base_preset: 'comprehensive', group_by_country: true, auto_select: true, custom_rules_json: '[]' }],
];

function command(binary: string, args: string[]): string {
    const result = spawnSync(binary, args, { encoding: 'utf8' });
    if (result.error) throw result.error;
    const output = `${result.stdout}${result.stderr}`.trim();
    if (result.status !== 0) throw new Error(output || `exit ${result.status}`);
    return output;
}

function version(text: string, pattern: RegExp): string {
    const found = text.match(pattern)?.[1];
    if (!found) throw new Error(`Unable to determine client version from: ${text.slice(0, 120)}`);
    return found;
}

const clients = {
    'sing-box': {
        format: 'singbox' as const,
        file: 'config.json',
        version: (binary: string) => version(command(binary, ['version']), /sing-box version (\S+)/),
        validate: (binary: string, _dir: string, file: string) => { command(binary, ['check', '-c', file]); },
        proxyCount: (text: string) => (JSON.parse(text).outbounds as Array<{ server?: unknown }>).filter(item => item.server).length,
    },
    mihomo: {
        format: 'clash' as const,
        file: 'config.yaml',
        version: (binary: string) => version(command(binary, ['-v']), /v(\d+\.\d+\.\d+)/),
        validate: (binary: string, dir: string, file: string) => { command(binary, ['-t', '-d', dir, '-f', file]); },
        proxyCount: (text: string) => ((yaml.load(text) as { proxies?: unknown[] }).proxies ?? []).length,
    },
};

async function main(): Promise<void> {
    const [name, binary] = process.argv.slice(2);
    const client = clients[name as keyof typeof clients];
    if (!client || !binary) throw new Error('Usage: check-clients <sing-box|mihomo> <binary>');
    console.warn = console.error = () => {};
    console.log(`${name} ${client.version(binary)}`);
    let failures = 0;
    for (const fixture of readdirSync(fixtures).sort()) {
        let nodes;
        try {
            nodes = await normalizeProxies(await parseSubscriptionText(readFileSync(join(fixtures, fixture), 'utf8')));
            if (!nodes.length) throw new Error('fixture yielded no proxies');
        } catch (error) {
            failures++;
            console.log(`FAIL ${fixture} [parse] ${error instanceof Error ? error.message : String(error)}`);
            continue;
        }
        for (const [variant, template] of variants) {
            const dir = mkdtempSync(join(tmpdir(), 'hangar-check-'));
            const file = join(dir, client.file);
            try {
                const output = await renderFromNodesAndTemplate(nodes, template, client.format);
                writeFileSync(file, output);
                const count = client.proxyCount(output);
                if (!count) throw new Error('render produced no proxies');
                client.validate(binary, dir, file);
                console.log(`ok ${fixture} [${variant}] ${count} proxies`);
            } catch (error) {
                failures++;
                console.log(`FAIL ${fixture} [${variant}] ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    if (failures) { console.log(`${failures} case(s) failed`); process.exitCode = 1; }
}

void main();

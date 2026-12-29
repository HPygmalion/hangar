// Renders the compatibility fixtures through Hangar's real render path and
// loads every result in a real client.
//
// Usage: npm run check:clients -- <sing-box|mihomo> <path to binary>
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { normalizeProxies } from '../src/hangar/intake.js';
import { parseSubscriptionText } from '../src/hangar/refresh.js';
import { renderFromNodesAndTemplate, type RenderTemplate } from '../src/hangar/render.js';

const FIXTURE_DIR = fileURLToPath(new URL('../test/fixtures/client-compat/', import.meta.url));

const VARIANTS: Record<string, RenderTemplate> = {
    minimal: {
        base_preset: 'minimal',
        group_by_country: true,
        auto_select: true,
        custom_rules_json: '[]',
    },
    comprehensive: {
        base_preset: 'comprehensive',
        group_by_country: true,
        auto_select: true,
        custom_rules_json: '[]',
    },
};

const run = (binary: string, args: string[]) => execFileSync(binary, args, { encoding: 'utf8', stdio: 'pipe' });

function runCheck(binary: string, args: string[]): string {
    const { status, stdout, stderr, error } = spawnSync(binary, args, { encoding: 'utf8' });
    if (error) throw error;
    const output = `${stdout}${stderr}`.trim();
    if (status !== 0) throw new Error(output || `exit code ${status}`);
    return output;
}

const CLIENTS = {
    'sing-box': {
        format: 'singbox' as const,
        version: (binary: string) => run(binary, ['version']).match(/sing-box version (\S+)/)?.[1] ?? '',
        assertVersion: (version: string) => {
            const [major, minor] = version.split('.').map(Number);
            if (major !== 1 || minor < 14) throw new Error(`Hangar emits sing-box 1.14 configs; got ${version}`);
            return version;
        },
        fileName: 'config.json',
        countProxies: (text: string) => JSON.parse(text).outbounds.filter((outbound: { server?: unknown }) => outbound.server).length,
        check: (binary: string, _dir: string, file: string) => runCheck(binary, ['check', '-c', file]),
    },
    mihomo: {
        format: 'clash' as const,
        version: (binary: string) => run(binary, ['-v']).match(/v(\d+\.\d+\.\d+)/)?.[1] ?? '',
        assertVersion: (version: string) => version,
        fileName: 'config.yaml',
        countProxies: (text: string) => (yaml.load(text) as { proxies?: unknown[] }).proxies?.length ?? 0,
        check: (binary: string, dir: string, file: string) => runCheck(binary, ['-t', '-d', dir, '-f', file]),
    },
};

async function main() {
    const [clientName, binary] = process.argv.slice(2);
    const client = CLIENTS[clientName as keyof typeof CLIENTS];
    if (!client || !binary) {
        console.log(`Usage: check-clients <${Object.keys(CLIENTS).join('|')}> <binary>`);
        process.exit(2);
    }

    console.warn = console.error = () => {};

    const version = client.assertVersion(client.version(binary));
    const workDir = mkdtempSync(join(tmpdir(), 'hangar-client-check-'));
    console.log(`${clientName} ${version}`);

    let failures = 0;
    for (const fixture of readdirSync(FIXTURE_DIR).sort()) {
        const input = readFileSync(join(FIXTURE_DIR, fixture), 'utf8');
        let nodes;
        try {
            nodes = await normalizeProxies(await parseSubscriptionText(input));
            if (nodes.length === 0) throw new Error('no nodes parsed from fixture');
        } catch (error) {
            failures++;
            console.log(`FAIL ${fixture} [parse]\n  ${error instanceof Error ? error.message : String(error)}`);
            continue;
        }

        for (const [variant, template] of Object.entries(VARIANTS)) {
            const label = `${fixture} [${variant}]`;
            const dir = mkdtempSync(join(workDir, 'case-'));
            const file = join(dir, client.fileName);
            try {
                const text = await renderFromNodesAndTemplate(nodes, template, client.format);
                writeFileSync(file, text);
                const proxies = client.countProxies(text);
                if (proxies === 0) throw new Error('no proxies in output');
                const output = client.check(binary, dir, file);
                console.log(`ok   ${label}: ${proxies} proxies`);
                if (/WARN/i.test(output)) console.log(output.split('\n').map(line => '     ' + line).join('\n'));
            } catch (error) {
                failures++;
                const message = error instanceof Error ? error.message : String(error);
                console.log(`FAIL ${label} (config kept at ${file})\n  ${message.split('\n').join('\n  ')}`);
            }
        }
    }

    if (failures > 0) {
        console.log(`\n${failures} case(s) failed`);
        process.exit(1);
    }
}

void main();

import { writeFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { CryptoBox } from '../src/hangar/crypto.js';
import { normalizeProxies } from '../src/hangar/intake.js';
import { applyOperators } from '../src/hangar/operators.js';
import { parseSubscriptionText } from '../src/hangar/refresh.js';
import { renderFromNodesAndTemplate } from '../src/hangar/render.js';
import { buildGroupPlan } from '../src/builders/helpers/groupPlan.js';
import { createTranslator } from '../src/i18n/index.js';
import { encodeBase64 } from '../src/utils.js';
import type { ProxyNode } from '../src/types/index.js';

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const COUNTRIES = ['香港', '日本', '台湾', '美国', '韩国', '新加坡', '德国', 'Relay'];

function makeProxies(count: number, mixed: boolean): ProxyNode[] {
    const rand = mulberry32(42);
    const nodes: ProxyNode[] = [];
    for (let i = 0; i < count; i++) {
        const country = COUNTRIES[i % COUNTRIES.length];
        const name = `${country}-${String(i).padStart(4, '0')}`;
        const server = `node-${Math.floor(rand() * 200)}.example.com`;
        const port = 443;
        const kind = mixed ? i % 5 : 0;
        if (kind === 1) {
            nodes.push({ tag: name, type: 'vmess', server, server_port: port, uuid: '22222222-2222-2222-2222-222222222222', alter_id: 0, security: 'auto', tls: { enabled: true, server_name: server }, transport: { type: 'ws', path: '/phf', headers: { host: server } } });
        } else if (kind === 2) {
            nodes.push({ tag: name, type: 'vless', server, server_port: port, uuid: '33333333-3333-3333-3333-333333333333', flow: 'xtls-rprx-vision', tls: { enabled: true, server_name: server, reality: { enabled: true, public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', short_id: 'abcd' } }, transport: { type: 'tcp' } });
        } else if (kind === 3) {
            nodes.push({ tag: name, type: 'trojan', server, server_port: port, password: 'bench-password-0000', security: 'tls', tls: { enabled: true, server_name: server }, transport: { type: 'tcp' } });
        } else if (kind === 4) {
            nodes.push({ tag: name, type: 'hysteria2', server, server_port: port, password: 'bench-password-0000', tls: { enabled: true, server_name: server, insecure: false } });
        } else {
            nodes.push({ tag: name, type: 'shadowsocks', server, server_port: port, method: 'aes-128-gcm', password: 'bench-password' });
        }
    }
    return nodes;
}

function toClashYaml(proxies: ProxyNode[]): string {
    return yaml.dump({
        proxies: proxies.map(p => ({
            name: p.tag, type: p.type === 'shadowsocks' ? 'ss' : p.type, server: p.server, port: p.server_port,
            ...(p.type === 'shadowsocks' ? { cipher: p.method, password: p.password } : {}),
            ...(p.type === 'vmess' ? { uuid: (p as any).uuid, alterId: 0, cipher: 'auto', tls: true, network: 'ws', 'ws-opts': { path: '/phf', headers: { Host: p.server } } } : {}),
            ...(p.type === 'vless' ? { uuid: (p as any).uuid, flow: 'xtls-rprx-vision', tls: true, servername: p.server, 'reality-opts': { 'public-key': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'short-id': 'abcd' }, udp: true } : {}),
            ...(p.type === 'trojan' ? { password: (p as any).password, sni: p.server } : {}),
            ...(p.type === 'hysteria2' ? { password: (p as any).password, sni: p.server } : {}),
        })),
    });
}

function toShareLinks(proxies: ProxyNode[]): string {
    return proxies.map(p => {
        const name = encodeURIComponent(String(p.tag));
        if (p.type === 'shadowsocks') return `ss://${encodeBase64(`${p.method}:${p.password}`).replace(/=+$/, '')}@${p.server}:${p.server_port}#${name}`;
        if (p.type === 'vless') return `vless://${(p as any).uuid}@${p.server}:${p.server_port}?encryption=none&flow=xtls-rprx-vision&security=reality&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=abcd&sni=${p.server}#${name}`;
        if (p.type === 'vmess') return `vmess://${encodeBase64(JSON.stringify({ v: '2', ps: p.tag, add: p.server, port: '443', id: (p as any).uuid, aid: '0', scy: 'auto', net: 'ws', path: '/phf', host: p.server, tls: 'tls' }))}`;
        if (p.type === 'trojan') return `trojan://${encodeURIComponent(String((p as any).password))}@${p.server}:${p.server_port}?sni=${p.server}#${name}`;
        return `hysteria2://${encodeURIComponent(String((p as any).password))}@${p.server}:${p.server_port}?sni=${p.server}#${name}`;
    }).join('\n');
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function timeRuns<T>(fn: () => Promise<T> | T, runs = 3): Promise<{ ms: number; maxMs: number; value: T }> {
    await fn();
    const times: number[] = [];
    let value: T | undefined;
    for (let i = 0; i < runs; i++) {
        const start = performance.now();
        value = await fn();
        times.push(performance.now() - start);
    }
    return { ms: median(times), maxMs: Math.max(...times), value: value as T };
}

const COUNTS = [100, 300, 500, 1000];
const PRESETS = ['minimal', 'balanced', 'comprehensive'] as const;
const OPS = [
    { op: 'filter_exclude' as const, value: '不存在的节点' },
    { op: 'regex_replace' as const, pattern: '-\\d+$', replacement: '' },
    { op: 'sort' as const, field: 'name', order: 'asc' as const },
    { op: 'dedupe' as const },
];

async function main(): Promise<void> {
    const box = new CryptoBox('bench-encryption-key-material-for-phase0-only');
    const t = createTranslator('zh-CN');
    const rows: Array<Record<string, unknown>> = [];
    for (const count of COUNTS) {
        for (const mixed of [false, true]) {
            const proxies = makeProxies(count, mixed);
            const inputs = [
                { name: 'clash-yaml', text: toClashYaml(proxies) },
                { name: 'base64-uri', text: encodeBase64(toShareLinks(proxies)) },
            ];
            for (const input of inputs) {
                const parsed = await timeRuns(() => parseSubscriptionText(input.text));
                const normalized = await normalizeProxies(parsed.value);
                const processed = applyOperators(normalized, OPS);
                const nodesJson = JSON.stringify(processed);
                const nodesJsonBytes = new TextEncoder().encode(nodesJson).byteLength;
                const encrypted = await timeRuns(async () => {
                    const cipher = await box.encrypt(nodesJson, 'source:bench:self');
                    return box.decrypt(cipher, 'source:bench:self');
                });
                for (const preset of PRESETS) {
                    for (const groupByCountry of [false, true]) {
                        const planRun = await timeRuns(() => buildGroupPlan({
                            proxyList: processed.map(n => n.name), translator: t, groupByCountry,
                            includeAutoSelect: true, includeReject: true, outbounds: [], customRules: [],
                            countryByName: Object.fromEntries(processed.map(n => [n.name, n.country])),
                        }));
                        void planRun;
                        for (const format of ['clash', 'singbox', 'surge', 'v2ray'] as const) {
                            const template = { base_preset: preset, group_by_country: groupByCountry, auto_select: true, custom_rules_json: '[]' };
                            const rendered = await timeRuns(async () => {
                                // Fresh nodes per run so builder mutation cannot leak between runs.
                                const fresh = applyOperators(normalized, OPS);
                                return renderFromNodesAndTemplate(fresh, template, format);
                            });
                            rows.push({
                                nodes: count, mixed, input: input.name, preset, groupByCountry, format,
                                parseMs: +parsed.ms.toFixed(3), parseMaxMs: +parsed.maxMs.toFixed(3),
                                aesMs: +encrypted.ms.toFixed(3),
                                groupPlanMs: +planRun.ms.toFixed(3),
                                renderMs: +rendered.ms.toFixed(3), renderMaxMs: +rendered.maxMs.toFixed(3),
                                nodesJsonBytes, renderedBytes: new TextEncoder().encode(rendered.value).byteLength,
                                heapDeltaMB: +(((process.memoryUsage().heapUsed) / 1048576)).toFixed(1),
                            });
                        }
                    }
                }
            }
        }
        console.error(`done ${count} nodes`);
    }
    const worstRender = rows.reduce((worst, row) => (row.renderMaxMs as number) > (worst?.renderMaxMs as number ?? -1) ? row : worst, rows[0]);
    const worstBytes = rows.reduce((worst, row) => (row.renderedBytes as number) > (worst?.renderedBytes as number ?? -1) ? row : worst, rows[0]);
    const report = { generatedAt: new Date().toISOString(), nodeVersion: process.version, rowCount: rows.length, worstRender, worstBytes, rows };
    const outPath = process.env.BENCH_OUT ?? '/tmp/hangar-phase0-bench.json';
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ outPath, rowCount: rows.length, worstRender, worstBytes }, null, 2));
}

void main();

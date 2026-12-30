import { describe, expect, it, vi } from 'vitest';
import yaml from 'js-yaml';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';
import { parseCustomRules, sanitizeRuleIds } from '../src/config/customRules.js';
import { generateRuleSets } from '../src/config/ruleGenerators.js';
import { createTranslator } from '../src/i18n/index.js';
import { parseAnytls } from '../src/parsers/protocols/anytlsParser.js';
import { parseHysteria2 } from '../src/parsers/protocols/hysteria2Parser.js';
import { parseTrojan } from '../src/parsers/protocols/trojanParser.js';
import { parseVless } from '../src/parsers/protocols/vlessParser.js';
import { parseVmess } from '../src/parsers/protocols/vmessParser.js';
import { parseShadowsocks } from '../src/parsers/protocols/shadowsocksParser.js';
import { parseClashYaml, parseSingboxJson, parseSurgeIni } from '../src/parsers/subscription/subscriptionContentParser.js';
import { COUNTRY_DATA, decodeBase64, encodeBase64, groupProxiesByCountry, parseCountryFromNodeName, tryDecodeSubscriptionLines } from '../src/utils.js';

const decode = (text: string): Record<string, any> => yaml.load(text) as Record<string, any>;
const ss = 'ss://YWVzLTI1Ni1nY206cGFzcw@hk.example.com:8388#HK-01';
const vless = 'vless://00000000-0000-4000-8000-000000000001@us.example.com:443?security=tls&sni=us.example.com&type=ws&path=%2Fchat&encryption=none#US-01';

describe('clean implementation primitives', () => {
    it('round-trips text through Base64 and unwraps subscriptions', () => {
        const links = `${ss}\n${vless}`;
        expect(decodeBase64(encodeBase64(links))).toBe(links);
        expect(tryDecodeSubscriptionLines(encodeBase64(links))).toEqual([ss, vless]);
    });

    it('recognizes country names without matching short codes inside words', () => {
        expect(parseCountryFromNodeName('Hong Kong-01')?.code).toBe('HK');
        expect(parseCountryFromNodeName('印度尼西亚节点')?.code).toBe('ID');
        expect(parseCountryFromNodeName('plus-node')).toBeNull();
        expect(parseCountryFromNodeName('VJP123')).toBeNull();
    });

    it('recognizes two-letter country codes and groups DE nodes under Germany', () => {
        for (const [code, info] of Object.entries(COUNTRY_DATA)) {
            expect(info.aliases).toContain(code);
        }
        expect(parseCountryFromNodeName('优选2 | DE | 3.78.97.64:443')).toMatchObject({ code: 'DE', name: 'Germany', emoji: '🇩🇪' });
        expect(parseCountryFromNodeName('DE-01')?.code).toBe('DE');
        expect(parseCountryFromNodeName('FR-01')?.code).toBe('FR');
        expect(parseCountryFromNodeName('node')).toBeNull();
        expect(parseCountryFromNodeName('mode')).toBeNull();
        const grouped = groupProxiesByCountry(['优选2 | DE | 3.78.97.64:443']);
        expect(grouped.Germany).toMatchObject({ emoji: '🇩🇪', proxies: ['优选2 | DE | 3.78.97.64:443'] });
    });

    it('groups renamed DE nodes into the Germany group when building Clash config', async () => {
        const link = 'ss://YWVzLTI1Ni1nY206cGFzcw@de.example.com:8388#' + encodeURIComponent('优选2 | DE | 3.78.97.64:443');
        const text = await new ClashConfigBuilder(link, 'minimal', [], null, 'zh-CN', 'clash.meta', true).build();
        const config = decode(text);
        expect(config['proxy-groups'].find((g: any) => g.name === '🇩🇪 Germany')?.proxies).toEqual(['优选2 | DE | 3.78.97.64:443']);
    });

    it('round-trips a SIP003 plugin into Clash option keys', () => {
        const link = 'ss://YWVzLTEyOC1nY206cGFzcw@hk.example.com:8388?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dcdn.example.com#SS-Obfs';
        const node = parseShadowsocks(link);
        expect(node).toMatchObject({ tag: 'SS-Obfs', type: 'shadowsocks', server: 'hk.example.com', server_port: 8388, method: 'aes-128-gcm', password: 'pass', plugin: 'obfs', plugin_opts: { mode: 'http', host: 'cdn.example.com' } });
        expect(parseShadowsocks('ss://not a subscription')).toBeNull();
    });

    it('reads VMess payloads and maps transport data', () => {
        const payload = { v: '2', ps: 'JP-WS', add: 'jp.example.com', port: '443', id: '00000000-0000-4000-8000-000000000002', aid: '0', net: 'ws', path: '/ws', host: 'jp.example.com', tls: 'tls' };
        const node = parseVmess(`vmess://${encodeBase64(JSON.stringify(payload))}`);
        expect(node).toMatchObject({ tag: 'JP-WS', type: 'vmess', transport: { type: 'ws', path: '/ws', headers: { host: 'jp.example.com' } }, tls: { enabled: true, server_name: undefined } });
        expect(node).not.toHaveProperty('network');
    });

    it('keeps VLESS Reality, encryption, uTLS and UDP fields', () => {
        const link = 'vless://00000000-0000-4000-8000-000000000003@198.51.100.7:443?security=reality&sni=example.com&pbk=abc&sid=12&fp=chrome&flow=xtls-rprx-vision&encryption=mlkem768x25519plus&type=xhttp&path=%2Fx&mode=packet-up&udp=false#R';
        const node = parseVless(link);
        expect(node).toMatchObject({ tag: 'R', type: 'vless', flow: 'xtls-rprx-vision', encryption: 'mlkem768x25519plus', udp: false, tls: { enabled: true, server_name: 'example.com', reality: { enabled: true, public_key: 'abc', short_id: '12' }, utls: { fingerprint: 'chrome' } }, transport: { type: 'xhttp', path: '/x', mode: 'packet-up' } });
    });

    it('uses TLS for Trojan unless security is explicitly disabled', () => {
        expect(parseTrojan('trojan://secret@example.com:443#T')?.tls?.enabled).toBe(true);
        expect(parseTrojan('trojan://secret@example.com:443?security=none#T')?.tls?.enabled).toBe(false);
    });

    it('parses Hysteria2 rate, obfs and port-hopping fields', () => {
        const node = parseHysteria2('hy2://secret@example.com:443?security=tls&sni=example.com&obfs=salamander&obfs-password=salt&mport=20000,30000-30005&up=50&down=1.5Gbps&hop-interval=30&fast-open=true#HY');
        expect(node).toMatchObject({ type: 'hysteria2', password: 'secret', ports: '20000,30000-30005', up: '50', fast_open: true, hop_interval: 30, obfs: { type: 'salamander', password: 'salt' }, tls: { enabled: true, server_name: 'example.com' } });
    });

    it('parses TUIC and AnyTLS URI extensions', () => {
        const tuic = parseVless(vless);
        expect(tuic.tag).toBe('US-01');
        const anytls = parseAnytls('anytls://secret@example.com?insecure=1&fp=chrome&idle-session-timeout=45#AT');
        expect(anytls).toMatchObject({ type: 'anytls', tag: 'AT', server: 'example.com', server_port: 443, password: 'secret', tls: { enabled: true, insecure: true, utls: { fingerprint: 'chrome' } }, 'idle-session-timeout': 45 });
    });
});

describe('subscription document readers', () => {
    it('extracts nodes and overrides from Clash YAML', () => {
        const parsed = parseClashYaml(`proxies:\n  - name: HK-YAML\n    type: ss\n    server: hk.example.com\n    port: 8388\n    cipher: aes-128-gcm\n    password: pass\nproxy-groups:\n  - name: Pick\n    type: select\n    proxies: [HK-YAML]\n`);
        expect(parsed?.type).toBe('yamlConfig');
        expect(parsed?.proxies[0]).toMatchObject({ tag: 'HK-YAML', type: 'shadowsocks', server_port: 8388 });
        expect(parsed?.config?.['proxy-groups']).toHaveLength(1);
    });

    it('extracts sing-box proxies and selector groups', () => {
        const parsed = parseSingboxJson(JSON.stringify({ outbounds: [
            { type: 'shadowsocks', tag: 'SG-JSON', server: 'sg.example.com', server_port: 8399, method: 'aes-128-gcm', password: 'pass' },
            { type: 'selector', tag: 'Pick', outbounds: ['SG-JSON'] },
            { type: 'direct', tag: 'DIRECT' },
        ], route: { final: 'Pick' } }));
        expect(parsed?.proxies).toHaveLength(1);
        expect(parsed?.config?.['proxy-groups']).toEqual([{ name: 'Pick', type: 'select', proxies: ['SG-JSON'] }]);
    });

    it('extracts Surge proxies and proxy groups', () => {
        const parsed = parseSurgeIni('[General]\ntimeout = 5\n[Proxy]\nJP-SS = ss, jp.example.com, 8388, encrypt-method=aes-128-gcm, password=pass\n[Proxy Group]\nPick = select, JP-SS, DIRECT\n[Rule]\nFINAL,DIRECT\n');
        expect(parsed?.proxies[0]).toMatchObject({ tag: 'JP-SS', server: 'jp.example.com', server_port: 8388 });
        expect(parsed?.config?.['proxy-groups']).toEqual([{ name: 'Pick', type: 'select', proxies: ['JP-SS', 'DIRECT'] }]);
    });
});

describe('configuration renderers', () => {
    it('groups Clash nodes by country and orders direct defaults first', async () => {
        const text = await new ClashConfigBuilder(`${ss}\n${vless}`, 'minimal', [], null, 'zh-CN', 'clash.meta', true).build();
        const config = decode(text);
        expect(config['proxy-groups'].find((g: any) => g.name === '🇭🇰 Hong Kong').proxies).toEqual(['HK-01']);
        expect(config['proxy-groups'].find((g: any) => g.name === createTranslator('zh-CN')('outboundNames.Private')).proxies[0]).toBe('DIRECT');
        expect(config.rules.at(-1)).toContain('MATCH,');
    });

    it('selects MRS for modern clients and YAML rule providers for legacy clients', async () => {
        const modern = decode(await new ClashConfigBuilder(ss, ['Google'], [], null, 'zh-CN', 'mihomo/1.19', false).build());
        const legacy = decode(await new ClashConfigBuilder(ss, ['Google'], [], null, 'zh-CN', 'ClashForWindows/0.20', false).build());
        expect(modern['rule-providers'].google.format).toBe('mrs');
        expect(legacy['rule-providers'].google.format).toBe('yaml');
    });

    it('keeps a compatible Clash URL as a provider and links groups to it', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(`proxies:\n  - name: HK-01\n    type: ss\n    server: hk.example.com\n    port: 8388\n    cipher: aes-128-gcm\n    password: pass\n`, { status: 200 }));
        const config = decode(await new ClashConfigBuilder('https://sub.example.com/clash', 'minimal', [], null, 'zh-CN', 'mihomo', true).build());
        fetchMock.mockRestore();
        const providerNames = Object.keys(config['proxy-providers']);
        expect(providerNames).toHaveLength(1);
        expect(config['proxy-groups'].find((g: any) => g.name === '⚡ 自动选择').use).toEqual(providerNames);
        expect(config['proxy-groups'].find((g: any) => g.name === '🇭🇰 Hong Kong').use).toEqual(providerNames);
    });

    it('keeps native sing-box network restrictions and drops VLESS encryption nodes', async () => {
        const native = JSON.stringify({ outbounds: [
            { type: 'vless', tag: 'Plain', server: 'example.com', server_port: 443, uuid: '00000000-0000-4000-8000-000000000004', encryption: 'none' },
            { type: 'vless', tag: 'Encrypted', server: 'example.com', server_port: 443, uuid: '00000000-0000-4000-8000-000000000004', encryption: 'mlkem768x25519plus' },
            { type: 'direct', tag: 'DIRECT' },
        ] });
        const config = await new SingboxConfigBuilder(native, 'minimal', [], null, 'zh-CN', 'mihomo').build();
        const proxies = (config.outbounds ?? []).filter(o => o.server);
        expect(proxies.map(o => o.tag)).toEqual(['Plain']);
        expect(config.route?.rules?.slice(0, 4)).toEqual([
            { action: 'sniff' }, { protocol: 'dns', action: 'hijack-dns' }, { clash_mode: 'direct', outbound: 'DIRECT' }, { clash_mode: 'global', outbound: '🚀 节点选择' },
        ]);
    });

    it('drops AnyTLS on sing-box 1.11 and converts rates for Hysteria2', async () => {
        const hya = 'hy2://secret@example.com:443?mport=20000,30000-30005&up=500%20Kbps&down=10000000%20bps#HY';
        const anytls = 'anytls://secret@example.com#AT';
        const old = await new SingboxConfigBuilder(`${hya}\n${anytls}`, 'minimal', [], null, 'zh-CN', 'sing-box', false, false, null, null, '1.11').build();
        const tags = (old.outbounds ?? []).filter(o => o.server).map(o => o.tag);
        expect(tags).toEqual(['HY']);
        const hy = old.outbounds?.find(o => o.tag === 'HY');
        expect(hy).toMatchObject({ server_ports: ['20000:20000', '30000:30005'], up_mbps: 1, down_mbps: 10 });
    });

    it('emits Surge sections and keeps unsupported nodes out of proxy groups', async () => {
        const output = await new SurgeConfigBuilder(`${ss}\n${vless}`, 'minimal', [], null, 'zh-CN', 'surge', false).build();
        expect(output).toContain('[General]');
        expect(output).toContain('HK-01 = ss, hk.example.com, 8388');
        expect(output).toContain('FINAL,🐟 漏网之鱼');
        const groupBlock = output.split('[Proxy Group]')[1]?.split('\n[Rule]')[0] ?? '';
        expect(groupBlock).toContain('HK-01');
        expect(groupBlock).not.toMatch(/Unsupported|US-01/);
    });

    it('collects ordered sing-box rule-set dependencies including DNS sets', () => {
        const result = generateRuleSets(['Google'], [{ site: 'custom-site,cn', ip: ['google', 'custom-ip'] }]);
        expect(result.site_rule_sets.map(item => item.tag)).toEqual(['google', 'geolocation-cn', 'cn', 'geolocation-!cn', 'custom-site']);
        expect(result.ip_rule_sets.map(item => item.tag)).toEqual(['google-ip', 'custom-ip-ip']);
    });

    it('rejects malformed custom rules and unsafe rule-set identifiers', () => {
        expect(() => parseCustomRules('{bad')).toThrow();
        expect(() => parseCustomRules('{"name":"not-array"}')).toThrow();
        expect(sanitizeRuleIds(['google', '../evil', 'a..b', 'ok.set'])).toEqual(['google', 'ok.set']);
        expect(parseCustomRules([{ name: ' LAN ', src_ip_cidr: '192.0.2.0/24, 192.0.2.9/32' }])[0]).toMatchObject({ name: 'LAN', src_ip_cidr: ['192.0.2.0/24', '192.0.2.9/32'] });
    });
});

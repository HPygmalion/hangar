import { afterEach, describe, expect, it, vi } from 'vitest';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import subscription from './fixtures/client-compat/singbox-route.json';

const build = input => new SingboxConfigBuilder(input, [], [], null, 'en-US').build();
const buildNode = async input => (await build(input)).outbounds.find(node => node.server);

afterEach(() => vi.unstubAllGlobals());

describe('sing-box subscription dependencies', () => {
    it('keeps remote route and DNS references scoped when an imported tag collides', async () => {
        const url = 'https://sub.example/config.json';
        const fetch = vi.fn(async () => new Response(JSON.stringify(subscription)));
        vi.stubGlobal('fetch', fetch);
        const { route, dns, outbounds } = await build(url);
        expect(fetch).toHaveBeenCalledOnce();
        expect(route.rule_set).toContainEqual(subscription.route.rule_set[0]);
        expect(route.rules).toContainEqual(subscription.route.rules[0]);
        const imported = route.rule_set.find(set => set.rules?.[0]?.domain_suffix?.includes('branch.example'));
        expect(imported.tag).not.toBe('cn');
        expect(route.rule_set).toContainEqual(expect.objectContaining({ type: 'remote', tag: 'cn' }));
        expect(route.rules.find(rule => rule.type === 'logical').rules[0].rule_set).toEqual(['office-sites', imported.tag]);
        expect(dns.rules[0].rule_set).toBe(imported.tag);
        expect(outbounds.find(node => node.tag === 'udp-only').network).toBe('udp');
        expect(outbounds.find(node => node.tag === 'tcp-only').network).toBe('tcp');
    });

    it('does not redirect built-in DNS rules or collide with another imported name', async () => {
        const { route } = subscription;
        const extra = { ...route.rule_set[0], tag: 'cn-import-1' };
        const config = await build(JSON.stringify({
            outbounds: subscription.outbounds,
            route: { ...route, rule_set: [...route.rule_set, extra] }
        }));
        const tags = config.route.rule_set.map(set => set.tag);
        expect(config.route.rule_set).toContainEqual(extra);
        expect(new Set(tags).size).toBe(tags.length);
        expect(config.dns.rules).toContainEqual(expect.objectContaining({ rule_set: ['geolocation-cn', 'cn'] }));
        expect(config.route.rule_set.find(set => set.tag === 'cn').type).toBe('remote');
    });

    it('keeps native network lists but not Clash or URI placeholders', async () => {
        const node = { ...subscription.outbounds[0], network: ['udp'] };
        expect((await buildNode(JSON.stringify({ outbounds: [node] }))).network).toEqual(['udp']);
        const yaml = 'proxies:\n  - {name: ss-node, type: ss, server: a.com, port: 443, cipher: aes-128-gcm, password: pw}';
        expect(await buildNode(yaml)).not.toHaveProperty('network');
        expect(await buildNode('hysteria2://pw@a.com:443?network=tcp#hy')).not.toHaveProperty('network');
    });
});

describe('sing-box Hysteria2', () => {
    it('normalizes standalone ports alongside ranges and never emits malformed ranges', async () => {
        const node = await buildNode('hy2://pw@a.com:443?mport=20000,30000-30005,443,0,70000,9-1#hy');
        expect(node.server_ports).toEqual(['20000:20000', '30000:30005', '443:443']);
        expect(node).not.toHaveProperty('ports');
    });

    it.each([
        ['"50 Mbps"', '"1 Gbps"', 50, 1000],
        ['"25"', '200', 25, 200],
        ['"2 MBps"', '"2500 Kbps"', 16, 2],
        ['"500 Kbps"', '"10000000 bps"', 1, 10]
    ])('converts YAML rates %s / %s to whole Mbps', async (up, down, upMbps, downMbps) => {
        const node = await buildNode(`proxies:
  - {name: hy, type: hysteria2, server: a.com, port: 443, password: pw, ports: "20000,30000-30005", up: ${up}, down: ${down}}`);
        expect(node.up_mbps).toBe(upMbps);
        expect(node.down_mbps).toBe(downMbps);
        expect(node.server_ports).toEqual(['20000:20000', '30000:30005']);
    });

    it('omits unparseable rates instead of emitting a string', async () => {
        const node = await buildNode('hysteria2://pw@a.com:443?up=oops&down=10#hy');
        expect(node).not.toHaveProperty('up_mbps');
        expect(node.down_mbps).toBe(10);
    });
});
